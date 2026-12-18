import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  DEFAULT_SERVER_SETTINGS,
  RELAY_DEVICE_SESSION_SUBJECT,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
} from "@threadlines/contracts";
import { participantSessionKey, sideSessionKey } from "@threadlines/shared/threadParticipants";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { HttpRouter, HttpServer } from "effect/http";
import type * as NetAddress from "effect/net/NetAddress";
import * as NodeHttp from "node:http";
import { describe, expect, it } from "vite-plus/test";

import { DESKTOP_BOOTSTRAP_SUBJECT } from "../auth/utils.ts";
import { ServerConfig } from "../config.ts";
import {
  ComputerControlService,
  makeComputerControlService,
  type ComputerControlServiceShape,
  type MakeComputerControlServiceOptions,
} from "../computerUse/ComputerControlService.ts";
import {
  type ComputerApprovalClientSession,
  isBrowserBundle,
  isBundleHardBlocked,
  isTrustedComputerApprovalClient,
  patchTouchesComputerControlSettings,
} from "../computerUse/trustedApprovalClient.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { AnalyticsService } from "../telemetry/Services/AnalyticsService.ts";
import * as McpComputerServer from "./McpComputerServer.ts";
import { MCP_COMPUTER_ROUTE_PATH } from "./McpHttpServer.ts";
import { mcpSessionRegistry } from "./McpSessionRegistry.ts";
import {
  computerToolsEnabled,
  windowsBrowserControlAvailable,
  windowsInspectionAvailable,
  windowsInteractionAvailable,
  windowsTools,
  unixComputerTools,
  computerStandbyKey,
  setProviderUnixComputerTools,
  setProviderWindowsTools,
} from "../computerUse/platform.ts";
import { measureThreadlinesEagerMcpTools } from "../provider/antigravity/AntigravityCustomizationBudget.ts";
import { buildComputerInstructions } from "../provider/computerInstructions.ts";
import {
  COMPUTER_TOOLS,
  claudeComputerToolIds,
  computerToolsForPlatform,
} from "./computerTools.ts";

const THREAD = ThreadId.make("4b7a3f12-9c8d-4e51-a2b3-0192837465ab");
const AGENT_A = ThreadParticipantId.make("a1111111-2222-4333-8444-555555555551");
const AGENT_B = ThreadParticipantId.make("b2222222-3333-4444-8555-666666666662");
const SIDE_TURN = SideTurnId.make("c3333333-4444-4555-8666-777777777773");

const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==";

const DESKTOP_CLIENT: ComputerApprovalClientSession = {
  localDesktopRenderer: true,
  subject: DESKTOP_BOOTSTRAP_SUBJECT,
  role: "owner",
  client: {
    label: "Threadlines Desktop",
    ipAddress: "127.0.0.1",
    deviceType: "desktop",
  },
};

const REMOTE_PHONE_CLIENT: ComputerApprovalClientSession = {
  subject: RELAY_DEVICE_SESSION_SUBJECT,
  role: "owner",
  client: {
    label: "iPhone",
    ipAddress: "127.0.0.1",
    deviceType: "mobile",
  },
};

const SAME_MACHINE_BROWSER_CLIENT: ComputerApprovalClientSession = {
  subject: "paired",
  role: "owner",
  client: {
    label: "Chrome",
    ipAddress: "127.0.0.1",
    deviceType: "desktop",
    browser: "Chrome",
  },
};

interface FakeBridgeCall {
  readonly route: string;
  readonly body: Record<string, unknown>;
}

interface FakeDesktopBridge {
  readonly url: string;
  readonly token: string;
  readonly calls: Array<FakeBridgeCall>;
  readonly syncedSettings: Array<{ enableComputerUse: boolean; enableChromeControl: boolean }>;
  readonly grants: Map<string, { caller: Record<string, unknown>; kind: string; paused: boolean }>;
  readonly close: () => Promise<void>;
}

type FakeBridgeRouteOverride = (
  body: Record<string, unknown>,
) => Promise<{ readonly status?: number; readonly payload: unknown }>;

async function startFakeDesktopBridge(
  overrides?: Readonly<Record<string, FakeBridgeRouteOverride>>,
): Promise<FakeDesktopBridge> {
  const token = "bridge-secret-token-for-test";
  const calls: Array<FakeBridgeCall> = [];
  const syncedSettings: Array<{ enableComputerUse: boolean; enableChromeControl: boolean }> = [];
  const grants = new Map<
    string,
    { caller: Record<string, unknown>; kind: string; paused: boolean }
  >();
  let grantSeq = 0;

  const server = NodeHttp.createServer(async (req, res) => {
    const auth = req.headers.authorization;
    if (auth !== `Bearer ${token}`) {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ ok: false, error: { code: "UNAUTHORIZED", message: "Bad bridge token" } }),
      );
      return;
    }

    const chunks: Array<Buffer> = [];
    for await (const chunk of req) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    }
    const rawBody = Buffer.concat(chunks).toString("utf8");
    const body = rawBody.length > 0 ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
    const route = req.url ?? "";
    calls.push({ route, body });

    const reply = (payload: unknown, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(payload));
    };

    const override = overrides?.[route];
    if (override !== undefined) {
      const overridden = await override(body);
      reply(overridden.payload, overridden.status ?? 200);
      return;
    }

    switch (route) {
      case "/v1/settings/sync": {
        syncedSettings.push({
          enableComputerUse: body.enableComputerUse === true,
          enableChromeControl: body.enableChromeControl === true,
        });
        reply({ ok: true, result: { synced: true } });
        return;
      }
      case "/v1/probe": {
        reply({
          ok: true,
          result: { accessibility: "ready", screenRecording: "ready" },
        });
        return;
      }
      case "/v1/chrome/probe": {
        reply({
          ok: true,
          result: {
            browsers: [{ id: "chrome", label: "Google Chrome", status: "ready", port: 9222 }],
            connectedBrowsers: [],
          },
        });
        return;
      }
      case "/v1/chrome/disconnect": {
        if (body.idleOnly !== true) {
          for (const [id, grant] of Array.from(grants.entries())) {
            if (grant.kind === "chrome_tab") {
              grants.delete(id);
            }
          }
        }
        reply({
          ok: true,
          result: {
            disconnectedCount: 1,
            connectedBrowsers: [],
          },
        });
        return;
      }
      case "/v1/grants/register": {
        grantSeq += 1;
        const grantId = `grant_${grantSeq}`;
        grants.set(grantId, {
          caller: (body.caller as Record<string, unknown>) ?? {},
          kind: String(body.kind ?? "app"),
          paused: false,
        });
        reply({
          ok: true,
          result: {
            grantId,
            expiresAtMs: Date.now() + 15_000,
            threadToken: body.threadToken ?? (body.remember ? "receipt" : undefined),
          },
        });
        return;
      }
      case "/v1/grants/renew": {
        const grantId = String(body.grantId ?? "");
        if (!grants.has(grantId)) {
          reply(
            { ok: false, error: { code: "GRANT_NOT_FOUND", message: "Grant not found." } },
            404,
          );
          return;
        }
        reply({
          ok: true,
          result: {
            grantId,
            expiresAtMs: Date.now() + 15_000,
            paused: grants.get(grantId)?.paused,
          },
        });
        return;
      }
      case "/v1/grants/revoke": {
        const grantId = String(body.grantId ?? "");
        const existed = grants.delete(grantId);
        reply({ ok: true, result: { revoked: existed } });
        return;
      }
      case "/v1/grants/revoke-session": {
        const sessionKey = String(body.sessionKey ?? "");
        const sessionGeneration = Number(body.sessionGeneration ?? -1);
        let revokedCount = 0;
        for (const [id, grant] of Array.from(grants.entries())) {
          if (
            grant.caller.sessionKey === sessionKey &&
            grant.caller.sessionGeneration === sessionGeneration
          ) {
            grants.delete(id);
            revokedCount += 1;
          }
        }
        reply({ ok: true, result: { revokedCount } });
        return;
      }
      case "/v1/grants/pause": {
        const grantId = String(body.grantId ?? "");
        const paused = body.paused === true;
        const grant = grants.get(grantId);
        if (!grant) {
          reply(
            { ok: false, error: { code: "GRANT_NOT_FOUND", message: "Grant not found." } },
            404,
          );
          return;
        }
        grant.paused = paused;
        reply({ ok: true, result: { grantId, paused } });
        return;
      }
      case "/v1/grants/stop-all": {
        const revokedCount = grants.size;
        grants.clear();
        reply({ ok: true, result: { revokedCount } });
        return;
      }
      case "/v1/computer/apps": {
        reply({
          ok: true,
          result: {
            apps: [
              {
                bundleId: "com.apple.textedit",
                name: "TextEdit",
                pid: 4242,
                approved: false,
                windows: [],
              },
            ],
          },
        });
        return;
      }
      case "/v1/computer/cancel_picker":
        reply({ ok: true, result: {} });
        return;
      case "/v1/computer/snapshot": {
        const grantId = String(body.grantId ?? "");
        if (!grants.has(grantId)) {
          reply({ ok: false, error: { code: "GRANT_REVOKED", message: "Grant revoked." } }, 403);
          return;
        }
        reply({
          ok: true,
          result: {
            generation: 1,
            windowId: 101,
            nodes: [{ ref: "e1", role: "AXButton", title: "Save" }],
          },
        });
        return;
      }
      case "/v1/computer/screenshot": {
        reply({
          ok: true,
          result: {
            mimeType: "image/png",
            base64: TINY_PNG_BASE64,
            width: 1,
            height: 1,
            logicalWidth: 1,
            logicalHeight: 1,
            scale: 1,
          },
        });
        return;
      }
      case "/v1/computer/action": {
        reply({ ok: true, result: { performed: true, action: body.action } });
        return;
      }
      case "/v1/chrome/tabs": {
        reply({
          ok: true,
          result: {
            tabs: [
              {
                browserId: "chrome",
                browserLabel: "Google Chrome",
                targetId: "tab-1",
                title: "Dashboard",
                origin: "https://app.example.com",
                sanitizedUrl: "https://app.example.com/dashboard",
              },
              {
                browserId: "chrome",
                browserLabel: "Google Chrome",
                targetId: "tab-2",
                title: "Billing",
                origin: "https://billing.example.com",
                sanitizedUrl: "https://billing.example.com/invoices",
              },
            ],
          },
        });
        return;
      }
      case "/v1/chrome/attach": {
        grantSeq += 1;
        const grantId = `cgrant_${grantSeq}`;
        grants.set(grantId, {
          caller: (body.caller as Record<string, unknown>) ?? {},
          kind: "chrome_tab",
          paused: false,
        });
        reply({
          ok: true,
          result: {
            grantId,
            approvedOrigin: String(body.expectedOrigin ?? ""),
            expiresAtMs: Date.now() + 15_000,
          },
        });
        return;
      }
      case "/v1/chrome/op": {
        const grantId = String(body.grantId ?? "");
        const grant = grants.get(grantId);
        if (!grant) {
          reply({ ok: false, error: { code: "GRANT_REVOKED", message: "Grant revoked." } }, 403);
          return;
        }
        const op = (body.op as Record<string, unknown>) ?? {};
        if (op.op === "screenshot") {
          reply({
            ok: true,
            result: {
              mimeType: "image/png",
              base64: TINY_PNG_BASE64,
              width: 1,
              height: 1,
              logicalWidth: 1,
              logicalHeight: 1,
              scale: 1,
            },
          });
          return;
        }
        if (op.op === "release") {
          grants.delete(grantId);
          reply({ ok: true, result: { released: true } });
          return;
        }
        reply({ ok: true, result: { op: op.op, generation: 1, ok: true } });
        return;
      }
      default: {
        reply({ ok: false, error: { code: "NOT_FOUND", message: `Unknown route ${route}` } }, 404);
      }
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    token,
    calls,
    syncedSettings,
    grants,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

const postMcp = (url: string, token: string | undefined, body: unknown, session?: string) =>
  fetch(url, {
    method: "POST",
    headers: {
      ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...(session !== undefined
        ? { "mcp-session-id": session, "mcp-protocol-version": "2025-06-18" }
        : {}),
    },
    body: JSON.stringify(body),
  });

const openMcpSession = async (url: string, token: string | undefined) => {
  const response = await postMcp(url, token, {
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "computer-test", version: "1" },
    },
  });
  if (response.status !== 200) {
    return { status: response.status } as const;
  }
  const session = response.headers.get("mcp-session-id") ?? "";
  await postMcp(url, token, { jsonrpc: "2.0", method: "notifications/initialized" }, session);
  return { status: 200, session } as const;
};

const callMcpTool = async (url: string, token: string, name: string, args: object = {}) => {
  const opened = await openMcpSession(url, token);
  if (!("session" in opened)) throw new Error(`MCP initialize rejected with ${opened.status}`);
  const response = await postMcp(
    url,
    token,
    { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: args } },
    opened.session,
  );
  const body = (await response.json()) as {
    result: {
      isError?: boolean;
      structuredContent?: Record<string, unknown>;
      content: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
    };
  };
  return body.result;
};

const waitFor = async (predicate: () => Promise<boolean> | boolean, timeoutMs = 4_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out waiting for condition");
};

const withComputerTestHarness = async <A>(
  options: {
    readonly settings?: Parameters<typeof ServerSettingsService.layerTest>[0];
    readonly windowsAppInteraction?: boolean;
    readonly windowsAppLaunch?: boolean;
    readonly windowsForegroundControl?: boolean;
    readonly windowsAppInspection?: boolean;
    readonly serviceOptions?: MakeComputerControlServiceOptions;
    readonly bridgeOverrides?: Readonly<Record<string, FakeBridgeRouteOverride>>;
    readonly onAnalyticsEvent?: (
      event: string,
      properties: Readonly<Record<string, unknown>> | undefined,
    ) => void;
  },
  run: (ctx: {
    readonly mcpUrl: string;
    readonly bridge: FakeDesktopBridge;
    readonly service: ComputerControlServiceShape;
    readonly settingsService: (typeof ServerSettingsService)["Service"];
    readonly setOutsideWork: (
      entries: ReadonlyArray<{
        readonly participantId: ThreadParticipantId | null;
        readonly connections: ReadonlyArray<{
          readonly connectionId: string;
          readonly name: string;
        }>;
        readonly since: string;
      }>,
    ) => void;
  }) => Promise<A>,
): Promise<A> => {
  const bridge = await startFakeDesktopBridge(options.bridgeOverrides);
  let outsideWork: ReadonlyArray<{
    readonly participantId: ThreadParticipantId | null;
    readonly connections: ReadonlyArray<{ readonly connectionId: string; readonly name: string }>;
    readonly since: string;
  }> = [];
  try {
    return await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const settingsLayer = ServerSettingsService.layerTest(options.settings);
          const configLayer = Layer.succeed(ServerConfig, {
            desktopControlUrl: bridge.url,
            desktopControlToken: bridge.token,
            windowsAppInspection: options.windowsAppInspection,
            windowsAppInteraction: options.windowsAppInteraction,
            windowsAppLaunch: options.windowsAppLaunch,
            windowsForegroundControl: options.windowsForegroundControl,
            desktopLaunchId: "launch-test-1",
          } as never);
          const projectionLayer = Layer.succeed(ProjectionSnapshotQuery, {
            getThreadDetailById: (threadId: ThreadId) =>
              Effect.succeed(
                Option.some({
                  id: threadId,
                  projectId: "project-test",
                  outsideWork,
                }),
              ),
            getThreadShellById: (threadId: ThreadId) =>
              Effect.succeed(
                Option.some({
                  id: threadId,
                  projectId: "project-test",
                  outsideWork,
                }),
              ),
            getProjectShellById: () => Effect.succeed(Option.none()),
          } as never);
          const computerLayer = Layer.effect(
            ComputerControlService,
            makeComputerControlService({ platform: "darwin", ...options.serviceOptions }),
          ).pipe(Layer.provide(Layer.mergeAll(configLayer, settingsLayer)));

          const analyticsLayer =
            options.onAnalyticsEvent !== undefined
              ? Layer.succeed(AnalyticsService, {
                  record: (event, properties) =>
                    Effect.sync(() => {
                      options.onAnalyticsEvent?.(event, properties);
                    }),
                  flush: Effect.void,
                  consent: {
                    isEnabledSync: () => true,
                    onDisabled: () => () => {},
                  },
                })
              : Layer.empty;

          const appLayer = Layer.mergeAll(
            settingsLayer,
            projectionLayer,
            computerLayer,
            analyticsLayer,
            NodeHttpServer.layer(() => NodeHttp.createServer(), { host: "127.0.0.1", port: 0 }),
          );
          return yield* Effect.gen(function* () {
            const service = yield* ComputerControlService;
            const settingsService = yield* ServerSettingsService;
            yield* McpComputerServer.layer.pipe(HttpRouter.serve, Layer.build);
            const httpServer = yield* HttpServer.HttpServer;
            const port = (httpServer.address as NetAddress.InetAddress).port;
            const mcpUrl = `http://127.0.0.1:${port}${MCP_COMPUTER_ROUTE_PATH}`;
            return yield* Effect.promise(() =>
              run({
                mcpUrl,
                bridge,
                service,
                settingsService,
                setOutsideWork: (entries) => {
                  outsideWork = entries;
                },
              }),
            );
          }).pipe(Effect.provide(appLayer));
        }),
      ),
    );
  } finally {
    await bridge.close();
  }
};

describe("trustedApprovalClient & policy guards", () => {
  const ownAddresses = () => new Set(["127.0.0.1", "::1", "192.168.1.10"]);

  it("trusts native desktop and remote paired devices, and rejects same-machine browsers and peers", () => {
    expect(isTrustedComputerApprovalClient(DESKTOP_CLIENT, ownAddresses)).toBe(true);
    expect(isTrustedComputerApprovalClient(REMOTE_PHONE_CLIENT, ownAddresses)).toBe(true);
    expect(
      isTrustedComputerApprovalClient(
        {
          subject: "paired",
          role: "owner",
          client: { label: "Remote phone", ipAddress: "192.168.1.99", deviceType: "mobile" },
        },
        ownAddresses,
      ),
    ).toBe(true);

    // Same-machine browser tabs (loopback, own LAN IP, OR desktop/unknown browsers paired via Relay) must never approve grants.
    expect(isTrustedComputerApprovalClient(SAME_MACHINE_BROWSER_CLIENT, ownAddresses)).toBe(false);
    expect(
      isTrustedComputerApprovalClient(
        {
          subject: RELAY_DEVICE_SESSION_SUBJECT,
          role: "owner",
          client: { label: "Relay Desktop Chrome", ipAddress: "127.0.0.1", deviceType: "unknown" },
        },
        ownAddresses,
      ),
    ).toBe(false);
    expect(
      isTrustedComputerApprovalClient(
        {
          subject: RELAY_DEVICE_SESSION_SUBJECT,
          role: "owner",
          client: { label: "Relay Mac Browser", ipAddress: "127.0.0.1", deviceType: "desktop" },
        },
        ownAddresses,
      ),
    ).toBe(false);
    expect(
      isTrustedComputerApprovalClient(
        {
          subject: "paired",
          role: "owner",
          client: {
            label: "Local LAN Chrome",
            ipAddress: "192.168.1.10",
            deviceType: "desktop",
            browser: "Chrome",
          },
        },
        ownAddresses,
      ),
    ).toBe(false);
    expect(
      isTrustedComputerApprovalClient(
        {
          subject: DESKTOP_BOOTSTRAP_SUBJECT,
          role: "peer",
          client: { label: "Linked Mac", ipAddress: "192.168.1.50", deviceType: "desktop" },
        },
        ownAddresses,
      ),
    ).toBe(false);
  });

  it("detects computer/Chrome settings patches and enforces hard-blocked + browser bundle rules", () => {
    expect(patchTouchesComputerControlSettings({ computerAppApprovalMode: "always" })).toBe(true);
    expect(patchTouchesComputerControlSettings({ chromeApprovalMode: "always" })).toBe(true);
    expect(patchTouchesComputerControlSettings({ enableComputerUse: true })).toBe(true);
    expect(patchTouchesComputerControlSettings({ enableWindowsAppInteraction: true })).toBe(true);
    expect(patchTouchesComputerControlSettings({ enableWindowsAppInspection: true })).toBe(true);
    expect(patchTouchesComputerControlSettings({ windowsAllowedApps: [] })).toBe(true);
    expect(
      patchTouchesComputerControlSettings({ removeWindowsAllowedApp: "win:package:Example!Mail" }),
    ).toBe(true);
    expect(patchTouchesComputerControlSettings({ windowsBlockedApps: [] })).toBe(true);
    expect(patchTouchesComputerControlSettings({ enableChromeControl: true })).toBe(true);
    expect(
      patchTouchesComputerControlSettings({ computerAlwaysAllowedApps: ["com.apple.TextEdit"] }),
    ).toBe(true);
    expect(patchTouchesComputerControlSettings({ computerBlockedApps: ["com.foo.bar"] })).toBe(
      true,
    );
    expect(patchTouchesComputerControlSettings({ enableDevices: true })).toBe(false);

    expect(isBundleHardBlocked("com.1password.1password")).toBe(true);
    expect(isBundleHardBlocked("com.apple.keychainaccess")).toBe(true);
    expect(isBundleHardBlocked("com.apple.systempreferences")).toBe(true);
    expect(isBundleHardBlocked("dev.threadlines.desktop")).toBe(true);
    expect(isBundleHardBlocked("com.apple.TextEdit")).toBe(false);

    expect(isBrowserBundle("com.google.Chrome")).toBe(true);
    expect(isBrowserBundle("org.chromium.Chromium")).toBe(true);
    expect(isBrowserBundle("com.apple.Safari")).toBe(true);
    expect(isBrowserBundle("company.thebrowser.Browser")).toBe(true);
    expect(isBrowserBundle("com.apple.TextEdit")).toBe(false);
  });
});

describe("McpComputerServer & ComputerControlService", () => {
  it("requires the local desktop bridge before offering Windows browser control", () => {
    const config = { desktopControlUrl: "http://127.0.0.1:1234", desktopControlToken: "test" };
    expect(windowsBrowserControlAvailable(config, "win32")).toBe(true);
    expect(windowsBrowserControlAvailable(undefined, "win32")).toBe(false);
    expect(windowsBrowserControlAvailable({ ...config, desktopControlToken: " " }, "win32")).toBe(
      false,
    );
    expect(
      windowsBrowserControlAvailable(
        { ...config, desktopControlUrl: "http://example.org:1234" },
        "win32",
      ),
    ).toBe(false);
    expect(windowsBrowserControlAvailable(config, "darwin")).toBe(false);
    const ready = { ...config, windowsAppInspection: true };
    expect(windowsInspectionAvailable(config, "win32")).toBe(false);
    expect(windowsInspectionAvailable(ready, "win32")).toBe(true);
    expect(windowsInteractionAvailable(ready, "win32")).toBe(false);
    expect(windowsInteractionAvailable({ ...ready, windowsAppInteraction: true }, "win32")).toBe(
      true,
    );
    expect(windowsInteractionAvailable({ ...config, windowsAppInteraction: true }, "win32")).toBe(
      false,
    );
    expect(windowsInspectionAvailable(ready, "darwin")).toBe(false);
    expect(windowsInspectionAvailable({ ...ready, desktopControlToken: "" }, "win32")).toBe(false);
  });

  it("ignores a saved Mac app preference when starting Windows sessions", () => {
    expect(computerToolsEnabled({ enableComputerUse: true }, "win32")).toBe(false);
    expect(computerToolsEnabled({ enableChromeControl: true }, "win32")).toBe(true);
    expect(computerToolsEnabled({ enableComputerUse: true }, "darwin")).toBe(true);
  });

  it("keeps Windows prompts and Claude tools aligned with the active Windows permissions", () => {
    for (const browser of [false, true])
      for (const inspection of [false, true])
        for (const interaction of [false, true])
          for (const foreground of [false, true])
            for (const launch of [false, true]) {
              const flags = windowsTools(
                {
                  enableChromeControl: browser,
                  enableWindowsAppInspection: inspection,
                  enableWindowsAppInteraction: interaction,
                  enableWindowsForegroundControl: foreground,
                  enableWindowsAppLaunch: launch,
                },
                true,
                true,
                true,
                true,
              );
              expect(flags.launch).toBe(inspection && launch);
              expect(flags.foreground).toBe(inspection && interaction && foreground);
              expect(flags.interaction).toBe(inspection && interaction);
              if (process.platform === "win32") {
                try {
                  setProviderWindowsTools(flags);
                  expect(computerStandbyKey(true)).toEqual(flags);
                  const base = {
                    ...DEFAULT_SERVER_SETTINGS,
                    enableChromeControl: false,
                    enableWindowsAppInspection: false,
                    enableWindowsAppInteraction: false,
                  };
                  const measured = measureThreadlinesEagerMcpTools({
                    ...base,
                    enableChromeControl: browser,
                    enableWindowsAppInspection: inspection,
                    enableWindowsAppInteraction: interaction,
                    enableWindowsForegroundControl: foreground,
                    enableWindowsAppLaunch: launch,
                  });
                  expect(measured.count - measureThreadlinesEagerMcpTools(base).count).toBe(
                    computerToolsForPlatform("win32", flags).length,
                  );
                } finally {
                  setProviderWindowsTools(undefined);
                }
              }
              const instructions = buildComputerInstructions("", "win32", flags);
              expect(instructions.includes("includeInstalled")).toBe(inspection && launch);
              expect(instructions.includes("chrome_connect")).toBe(browser);
              expect(instructions.includes("computer_snapshot")).toBe(inspection);
              expect(instructions.includes("ocr=true")).toBe(inspection);
              expect(instructions.includes("verified WebView2")).toBe(inspection);
              expect(instructions.includes("computer_press")).toBe(
                inspection && interaction && foreground,
              );
              expect(instructions.includes("computer_click")).toBe(inspection && interaction);
              expect(instructions.includes('action="menu"')).toBe(flags.interaction);
              expect(instructions.includes("reuse untouched eN refs")).toBe(flags.interaction);
              const tools = computerToolsForPlatform("win32", flags);
              const appTool = tools.find((tool) => tool.name === "computer_app");
              expect(!!appTool).toBe(flags.interaction || flags.launch || flags.foreground);
              if (appTool) {
                expect("menuPath" in appTool.parametersSchema.fields).toBe(flags.interaction);
                expect("launchId" in appTool.parametersSchema.fields).toBe(flags.launch);
                expect("mode" in appTool.parametersSchema.fields).toBe(flags.foreground);
              }
              expect(claudeComputerToolIds("win32", flags).sort()).toEqual(
                tools.map((tool) => "mcp__threadlines_computer__" + tool.name).sort(),
              );
            }
  });

  it("limits automatic Windows access to eligible windows and verified launch tickets", async () => {
    const app = {
      bundleId: "win:session:dev",
      pid: 42,
      appName: "Dev",
      publisher: "",
      blockId: "win:exe:dev",
    };
    const signed = {
      bundleId: "win:package:Demo!Notes",
      appName: "Notes",
      publisher: "Demo",
      launchId: "notes",
    };
    const ok = (result: object) => ({ payload: { ok: true, result } });
    const windows = [
      { windowId: 1, title: "One" },
      { windowId: 2, title: "Two" },
    ];
    let requiresConfirmation = false;
    await withComputerTestHarness(
      {
        windowsAppInspection: true,
        windowsAppInteraction: true,
        windowsForegroundControl: true,
        windowsAppLaunch: true,
        serviceOptions: { platform: "win32" },
        settings: {
          enableWindowsAppInspection: true,
          enableWindowsAppInteraction: true,
          enableWindowsForegroundControl: true,
          enableWindowsAppLaunch: true,
          computerAppApprovalMode: "always",
        },
        bridgeOverrides: {
          "/v1/computer/apps": async () => ok({ apps: [app] }),
          "/v1/computer/app_windows": async () =>
            ok({ ...app, windows, pickerId: "pick", requiresConfirmation }),
          "/v1/computer/launch_info": async () =>
            ok({
              ...signed,
              launchTicket: "ticket",
              access: "foreground",
              resolvedTarget: "Notes.exe",
              source: "package",
              requiresConfirmation,
            }),
          "/v1/computer/launch_app": async () =>
            ok({ ...signed, launched: true, bound: true, pid: 43, windowId: 3, title: "Notes" }),
        },
      },
      async ({ mcpUrl, bridge, service, settingsService }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        const state = () => Effect.runPromise(service.getState(DESKTOP_CLIENT, { refresh: false }));
        const snapshot = (extra = {}) =>
          callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            pid: app.pid,
            bundleId: app.bundleId,
            ...extra,
          });
        try {
          expect(
            (await callMcpTool(mcpUrl, cred.token, "computer_apps", {})).structuredContent,
          ).toMatchObject({ apps: [{ windows }] });
          expect((await snapshot()).structuredContent?.code).toBe("WINDOW_REQUIRED");
          expect((await snapshot({ windowId: 2 })).isError).toBe(false);
          expect(bridge.calls.find((c) => c.route === "/v1/grants/register")?.body).toMatchObject({
            automatic: true,
            windowId: 2,
            confirmForeground: true,
          });
          expect(
            (
              await callMcpTool(mcpUrl, cred.token, "computer_app", {
                action: "launch",
                launchId: "notes",
              })
            ).structuredContent,
          ).toMatchObject({ launched: true, bound: true });
          expect(
            bridge.calls.find((c) => c.route === "/v1/computer/launch_app")?.body,
          ).toMatchObject({ automatic: true, launchTicket: "ticket", bind: true });
          expect((await state()).pendingApprovals).toHaveLength(0);
          expect((await state()).activeGrants).toHaveLength(2);
          requiresConfirmation = true;
          const waiting = snapshot({ windowId: 1 });
          await waitFor(async () => !!(await state()).pendingApprovals.length);
          const requestId = (await state()).pendingApprovals[0]!.requestId;
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, { requestId, decision: "deny" }),
          );
          expect((await waiting).isError).toBe(true);
          await Effect.runPromise(
            settingsService.updateSettings({
              windowsBlockedApps: [{ bundleId: app.blockId, appName: app.appName }],
            }),
          );
          expect((await snapshot()).structuredContent?.code).toBe("TARGET_BLOCKED");
          await Effect.runPromise(
            settingsService.updateSettings({ computerAppApprovalMode: "ask" }),
          );
          await waitFor(() => bridge.grants.size === 0);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("separates app and tab approvals and preserves saved apps when switching back to ask", async () => {
    const ok = (result: object) => ({ payload: { ok: true, result } });
    const tab = {
      browserId: "chrome",
      browserLabel: "Chrome",
      targetId: "tab",
      title: "App",
      origin: "https://example.org",
      sanitizedUrl: "https://example.org/",
    };
    let tabs = [tab];
    const ready = Promise.withResolvers<void>();
    await withComputerTestHarness(
      {
        settings: {
          enableComputerUse: true,
          enableChromeControl: true,
          computerAlwaysAllowedApps: ["com.apple.TextEdit"],
          computerBlockedApps: ["com.example.blocked"],
          computerAppApprovalMode: "always",
          chromeApprovalMode: "always",
        },
        bridgeOverrides: {
          "/v1/chrome/tabs": async () => {
            await ready.promise;
            return ok({ tabs });
          },
          "/v1/chrome/prepare-open": async () =>
            ok({
              ...tab,
              url: tab.sanitizedUrl,
              displayUrl: tab.sanitizedUrl,
              alreadyConnected: true,
            }),
          "/v1/chrome/open-tab": async () => ({
            payload: {
              ok: false,
              error: {
                code: "ORIGIN_CHANGED",
                message: "Redirected",
                redirect: {
                  ...tab,
                  fromOrigin: tab.origin,
                  toOrigin: "https://docs.example.org",
                  toDisplayUrl: "https://docs.example.org/",
                },
              },
            },
          }),
        },
      },
      async ({ mcpUrl, bridge, settingsService, service }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        const snapshot = (bundleId: string) =>
          callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            pid: 4242,
            windowId: 101,
            bundleId,
          });
        const connect = () => callMcpTool(mcpUrl, cred.token, "chrome_connect", {});
        try {
          for (const bundleId of ["com.example.blocked", "com.apple.keychainaccess"])
            expect((await snapshot(bundleId)).structuredContent?.code).toBe("TARGET_BLOCKED");
          expect((await snapshot("com.apple.TextEdit")).isError).toBe(false);
          expect((await snapshot("com.example.app")).isError).toBe(false);
          const connecting = connect();
          const state = () =>
            Effect.runPromise(service.getState(DESKTOP_CLIENT, { refresh: false }));
          await waitFor(async () => !!(await state()).pendingApprovals.length);
          expect((await state()).pendingApprovals).toMatchObject([
            { kind: "chrome_tab", phase: "connecting", automatic: true, tabs: [] },
          ]);
          ready.resolve();
          expect((await connecting).isError).toBe(false);
          tabs = [];
          expect((await connect()).structuredContent?.code).toBe("TAB_REQUIRED");
          tabs = [{ ...tab, origin: "chrome://settings" }];
          expect((await connect()).structuredContent?.code).toBe("TAB_REQUIRED");
          tabs.push(tab);
          expect((await connect()).structuredContent?.code).toBe("TAB_REQUIRED");
          const opened = await callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: tab.sanitizedUrl,
          });
          expect(opened.structuredContent).toMatchObject({ origin: "https://docs.example.org" });
          expect(
            bridge.calls
              .filter((c) => c.route === "/v1/chrome/attach")
              .map((c) => c.body.automatic),
          ).toEqual([true, true]);
          expect(
            (await Effect.runPromise(service.getState(DESKTOP_CLIENT, { refresh: false })))
              .pendingApprovals,
          ).toHaveLength(0);
          await Effect.runPromise(settingsService.updateSettings({ chromeApprovalMode: "ask" }));
          await waitFor(() => bridge.grants.size === 2);
          await Effect.runPromise(
            settingsService.updateSettings({ computerAppApprovalMode: "ask" }),
          );
          await waitFor(() => bridge.grants.size === 1);
          expect([...bridge.grants.keys()]).toEqual(["grant_1"]);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("requires local consent before reusing a signed app launch in a thread", async () => {
    const app = {
      launchId: "opaque",
      bundleId: "win:package:Example!Notes",
      publisher: "Example",
      appName: "Notes",
      source: "package",
      resolvedTarget: "C:\\Private\\Notes.exe",
    };
    const target = { pid: 623, bundleId: app.bundleId, windowId: 101, title: "Notes" };
    const dispatched = Promise.withResolvers<void>(),
      release = Promise.withResolvers<void>();
    let stall = false;
    let access = "snapshot",
      multiple = false;
    const ok = (result: object) => ({ payload: { ok: true, result } });
    await withComputerTestHarness(
      {
        windowsAppInspection: true,
        windowsAppLaunch: true,
        windowsAppInteraction: true,
        windowsForegroundControl: true,
        serviceOptions: { platform: "win32" },
        settings: {
          enableWindowsAppInspection: true,
          windowsAllowedApps: [{ ...app, access: "snapshot" }],
          windowsBlockedApps: [{ bundleId: "win:exe:blocked", appName: "Blocked" }],
        },
        bridgeOverrides: {
          "/v1/computer/apps": async () => ok({ apps: [] }),
          "/v1/grants/pending-windows": async () =>
            ok({ pickerIds: ["ticket"], threadTokens: ["receipt"] }),
          "/v1/computer/installed_apps": async () =>
            ok({ apps: [app, { ...app, blockId: "win:exe:blocked" }] }),
          "/v1/computer/launch_info": async () =>
            ok({ ...app, launchTicket: "ticket", access, reuseToken: "receipt" }),
          "/v1/computer/launch_app": async ({ bind }) => {
            if (stall) {
              dispatched.resolve();
              await release.promise;
            }
            return ok({
              launched: true,
              ...(bind
                ? {
                    ...target,
                    bound: !multiple,
                    ...(multiple
                      ? { reason: "MULTIPLE_WINDOWS", windows: [{ title: "private" }] }
                      : {}),
                  }
                : { bound: false }),
            });
          },
        },
      },
      async ({ mcpUrl, settingsService, service, bridge }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          const opened = await openMcpSession(mcpUrl, cred.token);
          if (!("session" in opened)) throw Error("session");
          const schema = async () => {
            const response = await postMcp(
              mcpUrl,
              cred.token,
              { jsonrpc: "2.0", id: 2, method: "tools/list" },
              opened.session,
            );
            return JSON.stringify(((await response.json()) as { result: unknown }).result);
          };
          const list = () =>
            callMcpTool(mcpUrl, cred.token, "computer_apps", {
              includeInstalled: true,
              query: "Notes",
            });
          const launch = (extra = {}) =>
            callMcpTool(mcpUrl, cred.token, "computer_app", {
              action: "launch",
              launchId: app.launchId,
              reason: "Read\nnotes",
              ...extra,
            });
          const status = (client = DESKTOP_CLIENT) =>
            Effect.runPromise(service.getState(client, { refresh: false }));
          const requested = async () => {
            await waitFor(async () => !!(await status()).pendingApprovals.length);
            const req = (await status()).pendingApprovals[0]!;
            expect(req).toMatchObject({
              launch: { resolvedTarget: app.resolvedTarget, publisher: app.publisher },
              reason: "Read notes",
            });
            const remote = await status(REMOTE_PHONE_CLIENT);
            expect(remote.pendingApprovals).toHaveLength(1);
            expect(JSON.stringify(remote)).not.toContain("Private");
            return req.requestId;
          };
          expect(await schema()).not.toContain("includeInstalled");
          expect((await list()).isError).toBe(true);
          await Effect.runPromise(settingsService.updateSettings({ enableWindowsAppLaunch: true }));
          await waitFor(() => service.windowsTools?.()?.launch === true);
          expect(await schema()).toContain("includeInstalled");
          expect((await list()).structuredContent).toMatchObject({
            apps: [],
            installedApps: [{ ...app, resolvedTarget: "Notes.exe" }],
          });
          for (const extra of [{ args: ["file"] }, { path: "x" }, { action: "focus" }])
            expect((await launch(extra)).isError).toBe(true);
          const denied = launch();
          const requestId = await requested();
          const consent = { requestId, decision: "launch_only" as const, confirmLaunch: true };
          await expect(
            Effect.runPromise(service.respondApproval(REMOTE_PHONE_CLIENT, consent)),
          ).rejects.toThrow();
          await expect(
            Effect.runPromise(
              service.respondApproval(DESKTOP_CLIENT, { ...consent, decision: "always_allow" }),
            ),
          ).rejects.toThrow();
          await expect(
            Effect.runPromise(
              service.respondApproval(DESKTOP_CLIENT, { ...consent, confirmLaunch: false }),
            ),
          ).rejects.toThrow();
          await Effect.runPromise(
            service.respondApproval(REMOTE_PHONE_CLIENT, { requestId, decision: "deny" }),
          );
          expect((await denied).isError).toBe(true);
          expect(bridge.calls.some((c) => c.route === "/v1/computer/launch_app")).toBe(false);
          const only = launch();
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, { ...consent, requestId: await requested() }),
          );
          expect((await only).structuredContent).toEqual({ launched: true, bound: false });
          expect((await status()).activeGrants).toHaveLength(0);
          const read = launch();
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              ...consent,
              requestId: await requested(),
              decision: "launch_thread",
            }),
          );
          expect((await read).structuredContent).toEqual({
            ...target,
            launched: true,
            bound: true,
            grantId: expect.any(String),
          });
          expect((await status()).activeGrants).toMatchObject([{ inspection: "snapshot" }]);
          await Effect.runPromise(service.notifyThreadTurnEnded(THREAD));
          expect((await status()).activeGrants).toHaveLength(0);
          const reopened = await launch();
          expect(reopened.structuredContent).toMatchObject({ launched: true, bound: true });
          expect(JSON.stringify(reopened)).not.toContain("receipt");
          expect(
            bridge.calls.findLast((c) => c.route === "/v1/computer/launch_app")?.body,
          ).toMatchObject({ reuseToken: "receipt", access: "snapshot" });
          await Effect.runPromise(service.stopAll({}));
          await Effect.runPromise(
            settingsService.updateSettings({
              enableWindowsAppInteraction: true,
              enableWindowsForegroundControl: true,
            }),
          );
          await waitFor(() => service.windowsTools?.()?.foreground === true);
          access = "foreground";
          multiple = true;
          const multi = launch();
          const full = {
            ...consent,
            requestId: await requested(),
            decision: "launch_thread" as const,
            confirmInteraction: true,
            confirmForeground: true,
          };
          for (const patch of [{ confirmInteraction: false }, { confirmForeground: false }])
            await expect(
              Effect.runPromise(service.respondApproval(DESKTOP_CLIENT, { ...full, ...patch })),
            ).rejects.toThrow();
          await Effect.runPromise(service.respondApproval(DESKTOP_CLIENT, full));
          expect((await multi).structuredContent).toEqual({
            launched: true,
            bound: false,
            pid: 623,
            reason: "MULTIPLE_WINDOWS",
            appName: app.appName,
            bundleId: app.bundleId,
          });
          expect((await status()).activeGrants).toHaveLength(0);
          stall = true;
          const cancelled = launch();
          try {
            await Effect.runPromise(
              service.respondApproval(DESKTOP_CLIENT, { ...full, requestId: await requested() }),
            );
            await dispatched.promise;
            await Effect.runPromise(service.stopAll({}));
            expect((await cancelled).structuredContent).toMatchObject({
              code: "OUTCOME_UNKNOWN",
              retryable: false,
              inspectBeforeRetry: true,
            });
          } finally {
            release.resolve();
          }
          const stale = launch();
          await requested();
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsAppLaunch: false }),
          );
          expect((await stale).isError).toBe(true);
          expect(await schema()).not.toContain("includeInstalled");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("remembers a local Windows approval after exit, but never after Stop, Pause or a settings downgrade", async () => {
    const app = { bundleId: "win:package:Demo!Notes", appName: "Notes", publisher: "Demo" };
    let pid = 42,
      multiple = false;
    let ended = "",
      requiresConfirmation = false;
    const ok = (result: object) => ({ payload: { ok: true, result } });
    await withComputerTestHarness(
      {
        windowsAppInspection: true,
        windowsAppLaunch: true,
        windowsAppInteraction: true,
        serviceOptions: { platform: "win32", heartbeatInterval: Duration.millis(60) },
        settings: {
          enableWindowsAppInspection: true,
          enableWindowsAppLaunch: true,
          enableWindowsAppInteraction: true,
        },
        bridgeOverrides: {
          "/v1/grants/renew": async ({ grantId }) =>
            grantId === ended
              ? { payload: { ok: false, error: { message: "Closed", code: "TARGET_EXITED" } } }
              : ok({}),
          "/v1/grants/pending-windows": async () =>
            ok({ threadTokens: ["receipt"], pickerIds: ["offer", "ticket"] }),
          "/v1/computer/app_windows": async ({ threadToken }) =>
            ok({
              ...app,
              threadToken,
              requiresConfirmation,
              pickerId: "offer",
              windows: [
                { windowId: pid, title: "First" },
                ...(multiple ? [{ windowId: 11, title: "Second" }] : []),
              ],
            }),
          "/v1/computer/launch_info": async () =>
            ok({
              ...app,
              launchId: "notes",
              launchTicket: "ticket",
              reuseToken: "receipt",
              access: "interact",
              resolvedTarget: "Notes.exe",
              source: "package",
            }),
          "/v1/computer/launch_app": async () =>
            ok({
              ...app,
              launched: true,
              bound: true,
              disabled: true,
              pid,
              windowId: pid,
              title: "Notes",
            }),
        },
      },
      async ({ mcpUrl, service, settingsService }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        const state = () => Effect.runPromise(service.getState(DESKTOP_CLIENT, { refresh: false }));
        const read = () =>
          callMcpTool(mcpUrl, cred.token, "computer_snapshot", { bundleId: app.bundleId, pid });
        const launch = () =>
          callMcpTool(mcpUrl, cred.token, "computer_app", { action: "launch", launchId: "notes" });
        const respond = async (allow: boolean, client = DESKTOP_CLIENT) => {
          await waitFor(async () => !!(await state()).pendingApprovals.length);
          const req = (await state()).pendingApprovals[0]!;
          await Effect.runPromise(
            service.respondApproval(
              client,
              allow
                ? {
                    requestId: req.requestId,
                    decision: "allow_thread",
                    windowId: pid,
                    confirmWindow: true,
                    confirmInteraction: true,
                  }
                : { requestId: req.requestId, decision: "deny" },
            ),
          );
        };
        const approve = async (client = DESKTOP_CLIENT) => {
          const call = read();
          await respond(true, client);
          const result = await call;
          expect(result.isError).not.toBe(true);
          return result.structuredContent!.grantId as string;
        };
        const turn = () => Effect.runPromise(service.notifyThreadTurnEnded(THREAD));
        try {
          ended = await approve();
          await waitFor(async () => (await state()).activeGrants.length === 0);
          pid++;
          expect((await read()).isError).not.toBe(true);
          expect((await state()).activeGrants).toHaveLength(1);
          await turn();
          pid++;
          expect((await launch()).structuredContent).toMatchObject({
            launched: true,
            bound: true,
            disabled: true,
            pid,
          });
          await turn();
          pid++;
          multiple = true;
          const ambiguity = read();
          await respond(false);
          expect((await ambiguity).isError).toBe(true);
          multiple = false;
          requiresConfirmation = true;
          const takeover = read();
          await respond(false);
          expect((await takeover).isError).toBe(true);
          requiresConfirmation = false;
          const one = await read();
          await turn();
          await Effect.runPromise(
            service.stopGrant({ grantId: one.structuredContent!.grantId as string }),
          );
          const paused = await approve();
          await Effect.runPromise(
            service.pauseGrant(DESKTOP_CLIENT, { grantId: paused, paused: true }),
          );
          await turn();
          expect((await state()).activeGrants).toHaveLength(0);
          await approve(REMOTE_PHONE_CLIENT);
          await turn();
          const remoteLaunch = launch();
          await respond(false);
          expect((await remoteLaunch).isError).toBe(true);
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsAppInteraction: false }),
          );
          await waitFor(() => !service.windowsTools?.()?.interaction);
          const after = read();
          await respond(false);
          expect((await after).isError).toBe(true);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("changes Windows tools live and limits one window grant to the approved capabilities", async () => {
    const analytics: unknown[] = [];
    let pickerActive = true;
    let signer = "Example";
    let extraWindows = false;
    let ocrReady = true;
    const ocrItems = [
      { ref: "t1", text: "PRIVATE OCR", bounds: { x: 4, y: 6, width: 24, height: 16 } },
    ];
    const dispatched = Promise.withResolvers<void>();
    const releasePress = Promise.withResolvers<void>();
    await withComputerTestHarness(
      {
        windowsAppInspection: true,
        windowsAppInteraction: true,
        windowsForegroundControl: true,
        onAnalyticsEvent: (name, props) => {
          analytics.push([name, props]);
        },
        serviceOptions: { platform: "win32", heartbeatInterval: Duration.millis(75) },
        settings: { enableWindowsAppInspection: true },
        bridgeOverrides: {
          "/v1/computer/snapshot": async ({ params }) => {
            const requested = (params as { ocr?: boolean }).ocr;
            return {
              payload:
                requested && !ocrReady
                  ? {
                      ok: false,
                      error: {
                        code: "OCR_UNAVAILABLE",
                        message: "Use an approved screenshot.",
                        retryable: false,
                      },
                    }
                  : {
                      ok: true,
                      result: { snapshotId: "snap", nodes: [], ...(requested ? { ocrItems } : {}) },
                    },
            };
          },
          "/v1/computer/apps": async () => ({
            payload: {
              ok: true,
              result: {
                apps: [
                  {
                    pid: 42,
                    bundleId: "win:package:Test!Notes",
                    appName: "Notes",
                    publisher: signer,
                  },
                ],
              },
            },
          }),
          "/v1/grants/pending-windows": async () => ({
            payload: {
              ok: true,
              result: { pickerIds: pickerActive ? ["picker"] : [], threadTokens: ["receipt"] },
            },
          }),
          "/v1/computer/action": async (body) => {
            if (body.action === "click" && (body.params as { frameId?: string }).frameId)
              return {
                payload: {
                  ok: false,
                  error: {
                    code: "TARGET_DISABLED",
                    message: "The control is disabled.",
                    retryable: false,
                  },
                },
              };
            if (body.action === "drag") {
              pickerActive = false;
              return {
                payload: {
                  ok: false,
                  error: { code: "USER_TOOK_CONTROL", message: "Stopped", retryable: false },
                },
              };
            }
            if (body.action === "press") {
              dispatched.resolve();
              await releasePress.promise;
            }
            return {
              payload:
                body.action === "click"
                  ? {
                      ok: false,
                      error: { code: "STALE_SNAPSHOT", message: "Inspect again", retryable: false },
                    }
                  : { ok: true, result: { performed: true } },
            };
          },
          "/v1/computer/window_info": async (body) => ({
            payload: {
              ok: true,
              result: {
                pickerId: "picker",
                appName: "Notes",
                publisher: "Example",
                windows: [{ windowId: body.windowId, title: "From desktop" }],
              },
            },
          }),
          "/v1/computer/app_windows": async ({ threadToken }) => ({
            payload: {
              ok: true,
              result: {
                pickerId: "picker",
                threadToken,
                appName: "Notes",
                publisher: signer,
                windows: [
                  { windowId: 101, title: "Private notes" },
                  ...(extraWindows ? [{ windowId: 102, title: "Second" }] : []),
                ],
              },
            },
          }),
        },
      },
      async ({ mcpUrl, settingsService, service, bridge }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          const opened = await openMcpSession(mcpUrl, cred.token);
          if (!("session" in opened)) throw Error("session");
          let clickSchema = "";
          const tools = async () => {
            const response = await postMcp(
              mcpUrl,
              cred.token,
              { jsonrpc: "2.0", id: 2, method: "tools/list" },
              opened.session,
            );
            const body = (await response.json()) as { result: { tools: { name: string }[] } };
            expect(JSON.stringify(body.result.tools)).not.toMatch(
              /macOS|Apple Vision|ScreenCaptureKit/,
            );
            if (service.windowsTools?.()?.inspection)
              expect(body.result.tools.find((t) => t.name === "computer_snapshot")).toMatchObject({
                inputSchema: { properties: { ocr: { type: "boolean" } } },
              });
            clickSchema = JSON.stringify(
              body.result.tools.find((t) => t.name === "computer_click") ?? {},
            );
            return body.result.tools.map((t) => t.name).sort();
          };
          const native = ["computer_apps", "computer_screenshot", "computer_snapshot"];
          expect(await tools()).toEqual(native);
          const app = { bundleId: "win:package:Test!Notes", pid: 42 };
          const read = (name: string, args: object) => callMcpTool(mcpUrl, cred.token, name, args);
          const request = async () => {
            let requestId = "";
            await waitFor(async () => {
              const s = await Effect.runPromise(
                service.getState(REMOTE_PHONE_CLIENT, { refresh: false }),
              );
              requestId = s.pendingApprovals[0]?.requestId ?? "";
              return !!requestId;
            });
            return requestId;
          };
          const first = read("computer_snapshot", app);
          const requestId = await request();
          expect(
            (
              await Effect.runPromise(
                service.getState(SAME_MACHINE_BROWSER_CLIENT, { refresh: false }),
              )
            ).pendingApprovals,
          ).toEqual([]);
          await expect(
            Effect.runPromise(
              service.respondApproval(SAME_MACHINE_BROWSER_CLIENT, {
                requestId,
                decision: "allow_thread",
                windowId: 101,
              }),
            ),
          ).rejects.toThrow();
          await expect(
            Effect.runPromise(
              service.respondApproval(REMOTE_PHONE_CLIENT, {
                requestId,
                decision: "always_allow",
                windowId: 101,
              }),
            ),
          ).rejects.toThrow();
          for (const windowId of [undefined, 999])
            await expect(
              Effect.runPromise(
                service.respondApproval(REMOTE_PHONE_CLIENT, {
                  requestId,
                  decision: "allow_once",
                  ...(windowId ? { windowId } : {}),
                }),
              ),
            ).rejects.toThrow();
          await Effect.runPromise(
            service.respondApproval(REMOTE_PHONE_CLIENT, {
              requestId,
              decision: "allow_thread",
              confirmWindow: true,
              windowId: 101,
            }),
          );
          const result = await first;
          const grantId = result.structuredContent?.grantId as string;
          expect(grantId).toBeTruthy();
          await Effect.runPromise(service.notifyThreadTurnEnded(THREAD));
          const follow = { ...app, grantId, windowId: 101 };
          const ocrRead = () => read("computer_snapshot", { ...follow, ocr: true });
          expect(
            (await Effect.runPromise(service.getState(DESKTOP_CLIENT, { refresh: false })))
              .activeGrants,
          ).toHaveLength(0);
          const reacquired = await ocrRead();
          expect(reacquired.structuredContent?.grantId).not.toBe(grantId);
          expect(reacquired.structuredContent).toMatchObject({
            grantId: expect.any(String),
            ocrItems,
            snapshotId: "snap",
          });
          const currentState = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(JSON.stringify([analytics, currentState])).not.toContain("PRIVATE OCR");
          ocrReady = false;
          expect((await ocrRead()).structuredContent?.code).toBe("OCR_UNAVAILABLE");
          ocrReady = true;
          expect((await read("computer_snapshot", follow)).isError).toBe(false);
          expect((await read("computer_snapshot", { ...follow, windowId: 102 })).isError).toBe(
            true,
          );
          expect((await read("computer_screenshot", follow)).isError).toBe(false);
          expect(bridge.calls.some((c) => c.route === "/v1/computer/screenshot")).toBe(true);
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsAppInteraction: true }),
          );
          await waitFor(() => service.windowsTools?.()?.interaction === true);
          expect(await tools()).toEqual(
            [
              ...native,
              "computer_app",
              "computer_click",
              "computer_scroll",
              "computer_type",
            ].sort(),
          );
          const target = { ...app, windowId: 101, snapshotId: "snap", ref: "e2" };
          for (const patch of [{ grantId }, { grantId: "forged" }, { point: { x: 1, y: 2 } }])
            expect((await read("computer_click", { ...target, ...patch })).isError).toBe(true);
          const ocrTarget = { ...target, ref: "t1" };
          for (const name of ["computer_click", "computer_scroll"])
            expect((await read(name, { ...ocrTarget, deltaY: 12 })).structuredContent?.code).toBe(
              "NEEDS_FOREGROUND",
            );
          expect(
            (await read("computer_type", { ...ocrTarget, text: "x" })).structuredContent?.code,
          ).toBe("UNSUPPORTED_ACTION");
          const secret = "PRIVATE FIELD CONTENTS";
          expect(
            (await read("computer_type", { ...target, text: secret, submit: true })).isError,
          ).toBe(true);
          const once = read("computer_scroll", { ...target, deltaY: 20 });
          const onceId = await request();
          expect(
            (await Effect.runPromise(service.getState(REMOTE_PHONE_CLIENT, { refresh: false })))
              .pendingApprovals[0],
          ).toMatchObject({ windows: { actionSummary: "Scrolling", overwriteWarning: true } });
          await Effect.runPromise(
            service.respondApproval(REMOTE_PHONE_CLIENT, {
              requestId: onceId,
              confirmWindow: true,
              windowId: 101,
              decision: "allow_once",
              confirmInteraction: true,
            }),
          );
          const onceIdUsed = (await once).structuredContent?.grantId;
          expect(onceIdUsed).toBeTruthy();
          expect(
            (await read("computer_click", { ...target, grantId: onceIdUsed })).structuredContent
              ?.code,
          ).toBe("GRANT_MISMATCH");
          const write = read("computer_type", {
            ...target,
            text: secret,
            clear: true,
            actionLabel: secret,
            reason: secret,
          });
          const writeId = await request();
          const status = () =>
            Effect.runPromise(service.getState(REMOTE_PHONE_CLIENT, { refresh: false }));
          const pending = await status();
          expect(JSON.stringify(pending)).not.toContain(secret);
          expect(pending.pendingApprovals[0]).toMatchObject({
            windows: {
              operation: "interact",
              actionSummary: "Filling a field",
              overwriteWarning: true,
              candidates: [{ windowId: 101, title: "From desktop" }],
            },
          });
          const approve = {
            requestId: writeId,
            confirmWindow: true,
            windowId: 101,
            decision: "allow_thread" as const,
          };
          await expect(
            Effect.runPromise(service.respondApproval(REMOTE_PHONE_CLIENT, approve)),
          ).rejects.toThrow();
          await Effect.runPromise(
            service.respondApproval(REMOTE_PHONE_CLIENT, { ...approve, confirmInteraction: true }),
          );
          const written = await write;
          expect(written.structuredContent).toMatchObject({ performed: true, windowId: 101 });
          const writeTarget = { ...target, grantId: written.structuredContent?.grantId };
          const menu = {
            ...app,
            windowId: 101,
            grantId: writeTarget.grantId,
            action: "menu",
            menuPath: ["View", "Refresh"],
          };
          for (const menuPath of [[], [" "], [" View"], ["a".repeat(161)], Array(7).fill("File")]) {
            expect((await read("computer_app", { ...menu, menuPath })).isError).toBe(true);
          }
          expect((await read("computer_app", { ...menu, mode: "foreground" })).isError).toBe(true);
          expect((await read("computer_app", menu)).structuredContent).toMatchObject({
            performed: true,
            windowId: 101,
          });
          expect((await read("computer_click", writeTarget)).structuredContent?.code).toBe(
            "STALE_SNAPSHOT",
          );
          expect(JSON.stringify(await status())).not.toContain(secret);
          expect(JSON.stringify(analytics)).not.toContain(secret);
          expect(JSON.stringify(written)).not.toContain(secret);
          for (const name of ["computer_snapshot", "computer_screenshot"])
            expect((await read(name, writeTarget)).isError).toBe(false);
          expect((await read("computer_click", { ...writeTarget, windowId: 999 })).isError).toBe(
            true,
          );
          expect((await read("computer_scroll", { ...writeTarget, deltaY: 20 })).isError).toBe(
            false,
          );
          const fgTarget = { ...target, mode: "foreground" };
          expect(clickSchema).not.toContain("frameId");
          expect((await read("computer_click", fgTarget)).isError).toBe(true);
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsForegroundControl: true }),
          );
          await waitFor(() => service.windowsTools?.()?.foreground === true);
          expect(await tools()).toEqual(
            expect.arrayContaining(["computer_press", "computer_drag", "computer_app"]),
          );
          expect(clickSchema).toContain("frameId");
          for (const args of [
            { ...fgTarget, grantId: writeTarget.grantId },
            { ...fgTarget, submit: true },
          ]) {
            expect((await read("computer_type", { ...args, text: secret })).isError).toBe(true);
          }
          expect(
            (
              await read("computer_app", {
                ...app,
                windowId: 101,
                mode: "foreground",
                action: "launch",
              })
            ).isError,
          ).toBe(true);
          for (const [name, args] of [
            ["computer_press", { key: "Alt+Tab" }],
            ["computer_type", { text: "Hello\n" }],
            ["computer_scroll", { deltaY: 5, deltaX: 10 }],
          ] as const) {
            expect((await read(name, { ...fgTarget, ...args })).isError).toBe(true);
          }
          const fg = read("computer_type", {
            ...fgTarget,
            text: secret,
            reason: secret,
            actionLabel: secret,
            clear: true,
          });
          const consent = {
            requestId: await request(),
            decision: "allow_once" as const,
            windowId: 101,
            confirmForeground: true,
            confirmInteraction: true,
            confirmWindow: true,
          };
          expect(JSON.stringify(await status())).not.toContain(secret);
          expect(await status()).toMatchObject({ trustedClient: true, localDesktopClient: false });
          expect(
            await Effect.runPromise(service.getState(DESKTOP_CLIENT, { refresh: false })),
          ).toMatchObject({ trustedClient: true, localDesktopClient: true });
          expect(
            await Effect.runPromise(
              service.getState(SAME_MACHINE_BROWSER_CLIENT, { refresh: false }),
            ),
          ).toMatchObject({
            trustedClient: false,
            localDesktopClient: false,
            pendingApprovals: [],
          });
          expect((await status()).pendingApprovals[0]).toMatchObject({
            windows: { operation: "foreground", overwriteWarning: true },
          });
          await expect(
            Effect.runPromise(service.respondApproval(REMOTE_PHONE_CLIENT, consent)),
          ).rejects.toThrow();
          await expect(
            Effect.runPromise(
              service.respondApproval({ ...DESKTOP_CLIENT, localDesktopRenderer: false }, consent),
            ),
          ).rejects.toThrow();
          for (const patch of [
            { confirmForeground: false },
            { confirmWindow: false },
            { confirmInteraction: false },
          ]) {
            await expect(
              Effect.runPromise(service.respondApproval(DESKTOP_CLIENT, { ...consent, ...patch })),
            ).rejects.toThrow();
          }
          await Effect.runPromise(service.respondApproval(DESKTOP_CLIENT, consent));
          expect((await fg).structuredContent).toMatchObject({ performed: true });
          const press = read("computer_press", { ...fgTarget, key: "Enter" });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, { ...consent, requestId: await request() }),
          );
          try {
            await dispatched.promise;
            const active = (await status()).activeGrants.find((g) => g.inspection === "foreground");
            expect(active).toBeDefined();
            const focus = read("computer_app", {
              ...app,
              mode: "foreground",
              windowId: 101,
              action: "focus",
            });
            const next = await request();
            await expect(
              Effect.runPromise(
                service.respondApproval(DESKTOP_CLIENT, { ...consent, requestId: next }),
              ),
            ).rejects.toThrow(/active/);
            await Effect.runPromise(
              service.respondApproval(DESKTOP_CLIENT, { requestId: next, decision: "deny" }),
            );
            expect((await focus).isError).toBe(true);
            await Effect.runPromise(service.stopGrant({ grantId: active!.grantId }));
          } finally {
            releasePress.resolve();
          }
          expect(JSON.stringify(await press)).toContain("OUTCOME_UNKNOWN");
          const drag = read("computer_drag", {
            ...app,
            mode: "foreground",
            windowId: 101,
            frameId: "frame",
            from: { x: 0, y: 0 },
            to: { x: 10, y: 10 },
          });
          const dragId = await request();
          expect(
            (await read("computer_press", { ...fgTarget, key: "Tab" })).structuredContent?.code,
          ).toBe("APPROVAL_ALREADY_PENDING");
          const waiting = read("computer_press", { ...fgTarget, windowId: 102, key: "Tab" });
          await waitFor(async () => (await status()).pendingApprovals.length === 2);
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, { ...consent, requestId: dragId }),
          );
          expect(JSON.stringify(await drag)).toContain("USER_TOOK_CONTROL");
          expect((await status()).pendingApprovals).toEqual([]);
          expect((await waiting).isError).toBe(true);
          pickerActive = true;
          expect(JSON.stringify(analytics)).not.toContain(secret);
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsForegroundControl: false }),
          );
          await waitFor(() => service.windowsTools?.()?.foreground === false);
          expect(await tools()).not.toContain("computer_press");
          expect(clickSchema).not.toContain("frameId");
          expect((await read("computer_scroll", { ...writeTarget, deltaY: 20 })).isError).toBe(
            false,
          );
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsAppInteraction: false }),
          );
          await waitFor(() => service.windowsTools?.()?.interaction === false);
          expect(await tools()).toEqual(native);
          const disabled = await postMcp(
            mcpUrl,
            cred.token,
            {
              jsonrpc: "2.0",
              id: 3,
              method: "tools/call",
              params: { name: "computer_click", arguments: writeTarget },
            },
            opened.session,
          );
          expect(await disabled.json()).toMatchObject({ error: { code: expect.any(Number) } });
          expect((await read("computer_snapshot", writeTarget)).isError).toBe(false);
          expect((await read("computer_screenshot", app)).structuredContent?.grantId).toBe(
            writeTarget.grantId,
          );
          expect(bridge.grants.size).toBe(1);
          await Effect.runPromise(service.stopGrant({ grantId: String(writeTarget.grantId) }));
          expect((await read("computer_snapshot", follow)).isError).toBe(true);

          await Effect.runPromise(
            settingsService.updateSettings({
              enableWindowsAppInteraction: true,
              enableWindowsForegroundControl: true,
            }),
          );
          await waitFor(() => service.windowsTools?.()?.foreground === true);
          const save = read("computer_snapshot", app);
          const persistent = {
            ...consent,
            requestId: await request(),
            decision: "always_allow" as const,
          };
          expect((await status()).pendingApprovals[0]).toMatchObject({
            windows: {
              operation: "snapshot",
              includesForeground: true,
              includesInteraction: true,
              canAlwaysAllow: true,
              overwriteWarning: true,
            },
          });
          await expect(
            Effect.runPromise(service.respondApproval(REMOTE_PHONE_CLIENT, persistent)),
          ).rejects.toThrow();
          await expect(
            Effect.runPromise(
              service.respondApproval(DESKTOP_CLIENT, { ...persistent, confirmForeground: false }),
            ),
          ).rejects.toThrow();
          await Effect.runPromise(service.respondApproval(DESKTOP_CLIENT, persistent));
          const savedId = String((await save).structuredContent?.grantId);
          expect((await Effect.runPromise(settingsService.getSettings)).windowsAllowedApps).toEqual(
            [{ bundleId: app.bundleId, publisher: signer, appName: "Notes", access: "foreground" }],
          );
          const savedTarget = { ...fgTarget, grantId: savedId };
          const textRef = { ...savedTarget, ref: "t1" };
          const pointTarget = {
            ...app,
            windowId: 101,
            grantId: savedId,
            mode: "foreground",
            frameId: "frame",
            point: { x: 80, y: 40 },
          };
          expect((await read("computer_click", pointTarget)).structuredContent?.code).toBe(
            "TARGET_DISABLED",
          );
          expect(
            (await read("computer_scroll", { ...pointTarget, deltaY: 60 })).structuredContent,
          ).toMatchObject({ grantId: savedId, performed: true });
          expect(
            (await read("computer_press", { ...textRef, key: "Home" })).structuredContent?.code,
          ).toBe("UNSUPPORTED_ACTION");
          expect(
            (await read("computer_type", { ...textRef, text: "x" })).structuredContent?.code,
          ).toBe("UNSUPPORTED_ACTION");
          expect(
            (await read("computer_scroll", { ...textRef, deltaY: 120 })).structuredContent,
          ).toMatchObject({ grantId: savedId, performed: true });
          expect((await read("computer_click", textRef)).structuredContent?.code).toBe(
            "STALE_SNAPSHOT",
          );
          expect((await read("computer_app", { ...savedTarget, action: "focus" })).isError).toBe(
            false,
          );
          expect((await read("computer_type", { ...savedTarget, text: secret })).isError).toBe(
            false,
          );
          expect(
            (await read("computer_scroll", { ...target, deltaY: 1 })).structuredContent?.grantId,
          ).toBe(savedId);
          expect((await status()).activeGrants).toHaveLength(1);
          // Local Windows pill actions reach the server on lease renewal.
          const localGrant = bridge.grants.get(savedId)!;
          localGrant.paused = true;
          await waitFor(async () => (await status()).activeGrants[0]?.status === "paused");
          localGrant.paused = false;
          await waitFor(async () => (await status()).activeGrants[0]?.status === "active");
          await Effect.runPromise(
            service.pauseGrant(REMOTE_PHONE_CLIENT, { grantId: savedId, paused: true }),
          );
          expect((await read("computer_snapshot", app)).structuredContent?.code).toBe(
            "GRANT_PAUSED",
          );
          await expect(
            Effect.runPromise(
              service.pauseGrant(REMOTE_PHONE_CLIENT, { grantId: savedId, paused: false }),
            ),
          ).rejects.toThrow();
          await Effect.runPromise(
            service.pauseGrant(DESKTOP_CLIENT, { grantId: savedId, paused: false }),
          );
          expect((await read("computer_apps", {})).structuredContent?.apps).toMatchObject([
            { approved: true, windows: [{ windowId: 101, title: "Private notes" }] },
          ]);
          signer = "Different";
          expect(JSON.stringify(await read("computer_apps", {}))).not.toContain("Private notes");
          signer = "Example";
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsForegroundControl: false }),
          );
          await waitFor(async () => (await status()).activeGrants[0]?.inspection === "interact");
          await Effect.runPromise(
            settingsService.updateSettings({ enableWindowsForegroundControl: true }),
          );
          await waitFor(() => service.windowsTools?.()?.foreground === true);
          const reopened = await read("computer_app", { ...fgTarget, action: "focus" });
          expect(reopened.isError).toBe(false);
          const replacement = String(reopened.structuredContent?.grantId);
          expect(replacement).not.toBe(savedId);
          expect((await status()).activeGrants).toHaveLength(1);
          expect(bridge.grants.size).toBe(1);
          expect((await read("computer_snapshot", app)).structuredContent?.grantId).toBe(
            replacement,
          );
          await expect(
            Effect.runPromise(
              service.pauseGrant(REMOTE_PHONE_CLIENT, { grantId: savedId, paused: false }),
            ),
          ).rejects.toThrow(/no longer active/);
          await Effect.runPromise(service.notifyThreadTurnEnded(THREAD));
          const savedNext = await read("computer_snapshot", {
            ...app,
            windowId: 101,
            grantId: replacement,
          });
          expect(savedNext.isError).toBe(false);
          const renewedId = savedNext.structuredContent!.grantId as string;
          expect(renewedId).not.toBe(replacement);
          await Effect.runPromise(service.stopGrant({ grantId: renewedId }));
          extraWindows = true;
          expect((await read("computer_snapshot", app)).structuredContent?.code).toBe(
            "WINDOW_REQUIRED",
          );
          expect(
            (await read("computer_screenshot", { ...app, windowId: 102 })).structuredContent
              ?.windowId,
          ).toBe(102);
          expect((await read("computer_snapshot", app)).structuredContent?.code).toBe(
            "WINDOW_REQUIRED",
          );
          extraWindows = false;
          await Effect.runPromise(service.stopAll({}));
          expect((await read("computer_snapshot", app)).isError).toBe(false);
          expect((await status()).pendingApprovals).toEqual([]);
          await Effect.runPromise(
            settingsService.updateSettings({
              enableWindowsAppInteraction: false,
              windowsAllowedApps: [],
            }),
          );
          await waitFor(async () => !(await status()).activeGrants.length);
          const unsigned = read("computer_snapshot", { ...app, bundleId: "win:session:unsigned" });
          const unsignedId = await request();
          expect((await status()).pendingApprovals[0]).toMatchObject({
            windows: { canAlwaysAllow: false },
          });
          await expect(
            Effect.runPromise(
              service.respondApproval(DESKTOP_CLIENT, { ...persistent, requestId: unsignedId }),
            ),
          ).rejects.toThrow();
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, { requestId: unsignedId, decision: "deny" }),
          );
          expect((await unsigned).isError).toBe(true);
          const interrupted = read("computer_snapshot", app);
          await request();
          pickerActive = false;
          expect((await interrupted).structuredContent?.code).toBe("PICKER_EXPIRED");
          pickerActive = true;
          const denied = read("computer_snapshot", app);
          await Effect.runPromise(
            service.respondApproval(REMOTE_PHONE_CLIENT, {
              requestId: await request(),
              decision: "deny",
            }),
          );
          expect((await denied).isError).toBe(true);
          expect(bridge.calls.some((c) => c.route === "/v1/computer/cancel_picker")).toBe(true);
          const block = read("computer_snapshot", app);
          await Effect.runPromise(
            service.respondApproval(REMOTE_PHONE_CLIENT, {
              requestId: await request(),
              decision: "block",
            }),
          );
          expect((await block).isError).toBe(true);
          expect((await Effect.runPromise(settingsService.getSettings)).windowsBlockedApps).toEqual(
            [{ bundleId: app.bundleId, appName: "Notes" }],
          );
          for (const [browser, inspection] of [
            [true, true],
            [true, false],
            [false, false],
          ] as const) {
            await Effect.runPromise(
              settingsService.updateSettings({
                enableChromeControl: browser,
                enableWindowsAppInspection: inspection,
              }),
            );
            await waitFor(
              () =>
                service.windowsTools?.()?.browser === browser &&
                service.windowsTools?.()?.inspection === inspection,
            );
            expect(await tools()).toEqual(
              [
                ...(browser
                  ? COMPUTER_TOOLS.map((t) => t.name).filter((n) => n.startsWith("chrome_"))
                  : []),
                ...(inspection ? native : []),
              ].sort(),
            );
          }
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });
  it("offers only Chrome on Windows even with Mac settings copied over and skips the Mac helper", async () => {
    await withComputerTestHarness(
      {
        settings: { enableComputerUse: true, enableChromeControl: true },
        serviceOptions: { platform: "win32" },
      },
      async ({ mcpUrl, bridge, service }) => {
        const status = await Effect.runPromise(service.getState(DESKTOP_CLIENT));
        expect(status).toMatchObject({
          trustedClient: true,
          enableComputerUse: false,
          enableChromeControl: true,
          accessibility: "unavailable",
          screenRecording: "unavailable",
          chromeBrowsers: [{ id: "chrome", status: "ready" }],
        });
        expect(bridge.syncedSettings.at(-1)).toEqual({
          enableComputerUse: false,
          enableChromeControl: true,
        });
        expect(bridge.calls.some((call) => call.route === "/v1/probe")).toBe(false);
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          const opened = await openMcpSession(mcpUrl, cred.token);
          if (!("session" in opened)) throw new Error("expected session");
          const response = await postMcp(
            mcpUrl,
            cred.token,
            { jsonrpc: "2.0", id: 2, method: "tools/list" },
            opened.session,
          );
          const body = (await response.json()) as { result: { tools: Array<{ name: string }> } };
          expect(body.result.tools.map((t) => t.name).toSorted()).toEqual(
            COMPUTER_TOOLS.map((t) => t.name)
              .filter((name) => name.startsWith("chrome_"))
              .toSorted(),
          );
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("filters macOS and Linux tools, prompts, and Claude allowlists by individual toggles", async () => {
    for (const browser of [false, true]) {
      for (const nativeApps of [false, true]) {
        const macFlags = unixComputerTools(
          { enableChromeControl: browser, enableComputerUse: nativeApps },
          "darwin",
        );
        expect(macFlags).toEqual({ browser, nativeApps });
        const macTools = computerToolsForPlatform("darwin", undefined, macFlags);
        expect(macTools.some((t) => t.name.startsWith("chrome_"))).toBe(browser);
        expect(macTools.some((t) => t.name.startsWith("computer_"))).toBe(nativeApps);
        expect(claudeComputerToolIds("darwin", undefined, macFlags).toSorted()).toEqual(
          macTools.map((t) => `mcp__threadlines_computer__${t.name}`).toSorted(),
        );
        const macPrompt = buildComputerInstructions(
          "mcp__threadlines_computer__",
          "darwin",
          undefined,
          macFlags,
        );
        expect(macPrompt.includes("chrome_connect")).toBe(browser);
        expect(macPrompt.includes("computer_apps")).toBe(nativeApps);
        if (!browser && !nativeApps) expect(macPrompt).toBe("");

        const linuxFlags = unixComputerTools(
          { enableChromeControl: browser, enableComputerUse: nativeApps },
          "linux",
        );
        expect(linuxFlags).toEqual({ browser, nativeApps: false });
        const linuxTools = computerToolsForPlatform("linux", undefined, linuxFlags);
        expect(linuxTools.some((t) => t.name.startsWith("chrome_"))).toBe(browser);
        expect(linuxTools.some((t) => t.name.startsWith("computer_"))).toBe(false);
        const linuxPrompt = buildComputerInstructions(
          "mcp__threadlines_computer__",
          "linux",
          undefined,
          linuxFlags,
        );
        expect(linuxPrompt.includes("chrome_connect")).toBe(browser);
        expect(linuxPrompt.includes("computer_apps")).toBe(false);
      }
    }

    if (process.platform === "darwin") {
      try {
        const chromeOnly = { browser: true, nativeApps: false };
        setProviderUnixComputerTools(chromeOnly);
        expect(computerStandbyKey(true)).toEqual(chromeOnly);
        const base = {
          ...DEFAULT_SERVER_SETTINGS,
          enableChromeControl: false,
          enableComputerUse: false,
        };
        const withChrome = measureThreadlinesEagerMcpTools({
          ...base,
          enableChromeControl: true,
        });
        expect(withChrome.count - measureThreadlinesEagerMcpTools(base).count).toBe(
          COMPUTER_TOOLS.filter((t) => t.name.startsWith("chrome_")).length,
        );
        const withMac = measureThreadlinesEagerMcpTools({
          ...base,
          enableComputerUse: true,
        });
        expect(withMac.count - measureThreadlinesEagerMcpTools(base).count).toBe(
          COMPUTER_TOOLS.filter((t) => t.name.startsWith("computer_")).length,
        );
      } finally {
        setProviderUnixComputerTools(undefined);
      }
    }

    await withComputerTestHarness(
      {
        serviceOptions: { platform: "darwin" },
        settings: { enableComputerUse: false, enableChromeControl: true },
      },
      async ({ mcpUrl, settingsService }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          const initInstructions = async () => {
            const response = await postMcp(mcpUrl, cred.token, {
              jsonrpc: "2.0",
              id: 1,
              method: "initialize",
              params: {
                protocolVersion: "2025-06-18",
                capabilities: {},
                clientInfo: { name: "computer-test", version: "1" },
              },
            });
            const body = (await response.json()) as { result: { instructions?: string } };
            return body.result.instructions ?? "";
          };
          const chromeOnlyInstructions = await initInstructions();
          expect(chromeOnlyInstructions).toContain("chrome_*");
          expect(chromeOnlyInstructions).not.toContain("computer_*");
          expect(chromeOnlyInstructions).not.toContain("Windows");

          const opened = await openMcpSession(mcpUrl, cred.token);
          if (!("session" in opened)) throw new Error("expected session");
          const listNames = async () => {
            const response = await postMcp(
              mcpUrl,
              cred.token,
              { jsonrpc: "2.0", id: 2, method: "tools/list" },
              opened.session,
            );
            const body = (await response.json()) as { result: { tools: Array<{ name: string }> } };
            return body.result.tools.map((t) => t.name).toSorted();
          };
          expect(await listNames()).toEqual(
            COMPUTER_TOOLS.map((t) => t.name)
              .filter((name) => name.startsWith("chrome_"))
              .toSorted(),
          );

          await Effect.runPromise(
            settingsService.updateSettings({
              enableComputerUse: true,
              enableChromeControl: false,
            }),
          );
          // Reading immediately without waiting for async settings subscription still sees fresh settings.
          expect(await listNames()).toEqual(
            COMPUTER_TOOLS.map((t) => t.name)
              .filter((name) => name.startsWith("computer_"))
              .toSorted(),
          );
          const nativeOnlyInstructions = await initInstructions();
          expect(nativeOnlyInstructions).toContain("computer_*");
          expect(nativeOnlyInstructions).not.toContain("chrome_*");
          expect(nativeOnlyInstructions).not.toContain("Windows");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("enforces bearer auth, side-runtime isolation, tools/list schema validity, and outsideLimit", async () => {
    await withComputerTestHarness(
      { settings: { enableComputerUse: true, enableChromeControl: true } },
      async ({ mcpUrl, setOutsideWork }) => {
        // Missing & invalid tokens -> 401
        expect((await openMcpSession(mcpUrl, undefined)).status).toBe(401);
        expect((await openMcpSession(mcpUrl, "wrong-token")).status).toBe(401);

        // Credential without computer: true -> 401
        const noComputer = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({ sessionKey: THREAD, browser: true, room: false }),
        );
        try {
          expect((await openMcpSession(mcpUrl, noComputer.token)).status).toBe(401);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, noComputer.generation));
        }

        // Side runtime credential MUST NEVER receive computer access even if computer: true is requested.
        const sideKey = sideSessionKey(THREAD, SIDE_TURN, AGENT_A);
        const sideCred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: sideKey,
            browser: true,
            room: true,
            computer: true,
            sideKind: "review",
          }),
        );
        try {
          const sideScope = await Effect.runPromise(mcpSessionRegistry.resolve(sideCred.token));
          expect(sideScope?.computer).toBe(false);
          expect((await openMcpSession(mcpUrl, sideCred.token)).status).toBe(401);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(sideKey, sideCred.generation));
        }

        // Authorized session lists all 19 tools with object schemas.
        const mainCred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          const opened = await openMcpSession(mcpUrl, mainCred.token);
          expect(opened.status).toBe(200);
          if (!("session" in opened)) throw new Error("expected session");
          const listRes = await postMcp(
            mcpUrl,
            mainCred.token,
            { jsonrpc: "2.0", id: 2, method: "tools/list" },
            opened.session,
          );
          const listBody = (await listRes.json()) as {
            result: { tools: Array<{ name: string; inputSchema: { type?: unknown } }> };
          };
          expect(listBody.result.tools.map((t) => t.name).toSorted()).toEqual(
            COMPUTER_TOOLS.map((t) => t.name).toSorted(),
          );
          expect(listBody.result.tools.filter((t) => t.inputSchema.type !== "object")).toEqual([]);

          // outsideLimit blocks computer tools cleanly.
          setOutsideWork([
            {
              participantId: null,
              connections: [{ connectionId: "conn-1", name: "External Bot" }],
              since: "2026-12-08T00:00:00.000Z",
            },
          ]);
          const blocked = await callMcpTool(mcpUrl, mainCred.token, "computer_apps", {});
          expect(blocked.isError).toBe(true);
          expect(blocked.structuredContent?.code).toBe("OUTSIDE_WORK_LIMITED");
          expect(blocked.content[0]?.text).toContain("External Bot");
        } finally {
          setOutsideWork([]);
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, mainCred.generation));
        }
      },
    );
  });

  it("syncs settings to desktop bridge, blocks when disabled, and revokes on toggle-off or blocklist add", async () => {
    await withComputerTestHarness(
      { settings: { enableComputerUse: false, enableChromeControl: false } },
      async ({ mcpUrl, bridge, service, settingsService }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          expect(bridge.syncedSettings.at(-1)).toEqual({
            enableComputerUse: false,
            enableChromeControl: false,
          });

          const disabledApps = await callMcpTool(mcpUrl, cred.token, "computer_apps", {});
          expect(disabledApps.isError).toBe(true);
          expect(disabledApps.structuredContent?.code).toBe("COMPUTER_USE_DISABLED");

          const disabledChrome = await callMcpTool(mcpUrl, cred.token, "chrome_connect", {});
          expect(disabledChrome.isError).toBe(true);
          expect(disabledChrome.structuredContent?.code).toBe("CHROME_CONTROL_DISABLED");

          // Turn on computer use + add com.apple.TextEdit to always-allow so grant registers immediately.
          await Effect.runPromise(
            settingsService.updateSettings({
              enableComputerUse: true,
              computerAlwaysAllowedApps: ["com.apple.TextEdit"],
            }),
          );
          await waitFor(() => bridge.syncedSettings.at(-1)?.enableComputerUse === true);

          const snap = await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
          });
          expect(snap.isError).toBe(false);
          expect(bridge.grants.size).toBe(1);

          // Adding com.apple.TextEdit to computerBlockedApps immediately revokes the active grant.
          await Effect.runPromise(
            settingsService.updateSettings({
              computerBlockedApps: ["com.apple.TextEdit"],
            }),
          );
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            return state.activeGrants.length === 0 && bridge.grants.size === 0;
          });

          const blockedNow = await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
          });
          expect(blockedNow.isError).toBe(true);
          expect(blockedNow.structuredContent?.code).toBe("TARGET_BLOCKED");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("enforces trusted-client approval, allow_once auto-revoke, allow_thread reuse, always_allow persistence, and native image screenshots", async () => {
    await withComputerTestHarness(
      { settings: { enableComputerUse: true, enableChromeControl: false } },
      async ({ mcpUrl, bridge, service, settingsService }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // Hard-blocked password manager fails immediately without creating an approval card.
          const blocked1p = await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.1password.1password",
            pid: 999,
            windowId: 1,
          });
          expect(blocked1p.isError).toBe(true);
          expect(blocked1p.structuredContent?.code).toBe("TARGET_BLOCKED");

          // Unified browser policy: Chrome fails when enableChromeControl is off.
          const blockedChrome = await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.google.Chrome",
            pid: 888,
            windowId: 2,
          });
          expect(blockedChrome.isError).toBe(true);
          expect(blockedChrome.structuredContent?.code).toBe("CHROME_CONTROL_DISABLED");

          // 1) allow_once flow: triggers pending approval card, rejects untrusted browser tab, succeeds & auto-revokes on desktop approval.
          const oncePromise = callMcpTool(mcpUrl, cred.token, "computer_screenshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            reason: "Inspect document",
          });

          let requestId = "";
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = state.pendingApprovals[0];
            if (req && req.kind === "app") {
              requestId = req.requestId;
              return true;
            }
            return false;
          });

          // Untrusted same-machine browser client MUST NOT see pending approvals.
          const untrustedState = await Effect.runPromise(
            service.getState(SAME_MACHINE_BROWSER_CLIENT, { refresh: false }),
          );
          expect(untrustedState.pendingApprovals).toEqual([]);

          // Same-machine browser tab MUST NOT approve.
          const untrustedErr = await Effect.runPromise(
            service
              .respondApproval(SAME_MACHINE_BROWSER_CLIENT, { requestId, decision: "allow_once" })
              .pipe(Effect.flip),
          );
          expect(untrustedErr.code).toBe("UNTRUSTED_APPROVAL_CLIENT");

          // Trusted desktop approves allow_once -> call returns native MCP image block & grant is auto-revoked.
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, { requestId, decision: "allow_once" }),
          );
          const shotResult = await oncePromise;
          expect(shotResult.isError).toBe(false);
          const imageBlock = shotResult.content.find((b) => b.type === "image");
          expect(imageBlock).toBeDefined();
          expect(imageBlock?.mimeType).toBe("image/png");
          expect(imageBlock?.data).toBe(TINY_PNG_BASE64);
          expect(bridge.grants.size).toBe(0);

          // 2) allow_thread from paired remote phone -> reused on subsequent call without prompting again.
          const threadPromise = callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
          });
          let threadReqId = "";
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = state.pendingApprovals[0];
            if (req && req.kind === "app") {
              threadReqId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(REMOTE_PHONE_CLIENT, {
              requestId: threadReqId,
              decision: "allow_thread",
            }),
          );
          const snap1 = await threadPromise;
          expect(snap1.isError).toBe(false);
          expect(bridge.grants.size).toBe(1);

          // Second call reuses the existing thread grant immediately without creating another approval.
          const snap2 = await callMcpTool(mcpUrl, cred.token, "computer_click", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            ref: "e1",
          });
          expect(snap2.isError).toBe(false);
          expect(bridge.grants.size).toBe(1);

          // 3) always_allow on whole browser is forbidden even when enableChromeControl is true.
          await Effect.runPromise(settingsService.updateSettings({ enableChromeControl: true }));
          const browserPromise = callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.google.Chrome",
            pid: 888,
            windowId: 2,
          });
          let browserReqId = "";
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = state.pendingApprovals.find(
              (r) => r.kind === "app" && r.bundleId === "com.google.chrome",
            );
            if (req) {
              browserReqId = req.requestId;
              return true;
            }
            return false;
          });
          const forbiddenAlways = await Effect.runPromise(
            service
              .respondApproval(DESKTOP_CLIENT, {
                requestId: browserReqId,
                decision: "always_allow",
              })
              .pipe(Effect.flip),
          );
          expect(forbiddenAlways.code).toBe("WHOLE_BROWSER_ALWAYS_ALLOW_FORBIDDEN");
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, { requestId: browserReqId, decision: "deny" }),
          );
          const deniedBrowser = await browserPromise;
          expect(deniedBrowser.isError).toBe(true);
          expect(deniedBrowser.structuredContent?.code).toBe("APPROVAL_DENIED");

          // 4) always_allow on a regular app persists into ServerSettings.
          const notesPromise = callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.apple.Notes",
            pid: 5555,
            windowId: 77,
          });
          let notesReqId = "";
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = state.pendingApprovals.find(
              (r) => r.kind === "app" && r.bundleId === "com.apple.notes",
            );
            if (req) {
              notesReqId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: notesReqId,
              decision: "always_allow",
            }),
          );
          const notesSnap = await notesPromise;
          expect(notesSnap.isError).toBe(false);
          const updatedSettings = await Effect.runPromise(settingsService.getSettings);
          expect(updatedSettings.computerAlwaysAllowedApps).toContain("com.apple.notes");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it.each(["darwin", "win32"] as const)("enforces tab grants on %s", async (platform) => {
    await withComputerTestHarness(
      { settings: { enableChromeControl: true }, serviceOptions: { platform } },
      async ({ mcpUrl, bridge, service }) => {
        const keyA = participantSessionKey(THREAD, AGENT_A);
        const keyB = participantSessionKey(THREAD, AGENT_B);
        const credA = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: keyA,
            browser: true,
            room: true,
            computer: true,
          }),
        );
        const credB = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: keyB,
            browser: true,
            room: true,
            computer: true,
          }),
        );
        try {
          const connectPromise = callMcpTool(mcpUrl, credA.token, "chrome_connect", {
            reason: "Read dashboard metrics",
          });
          let tabReqId = "";
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = state.pendingApprovals[0];
            if (req && req.kind === "chrome_tab" && req.phase !== "connecting") {
              tabReqId = req.requestId;
              expect(req.tabs).toHaveLength(2);
              return true;
            }
            return false;
          });

          // Untrusted local browser client MUST NOT see Chrome tab candidates before approval.
          const untrustedTabState = await Effect.runPromise(
            service.getState(SAME_MACHINE_BROWSER_CLIENT, { refresh: false }),
          );
          expect(untrustedTabState.pendingApprovals).toEqual([]);

          // always_allow and tampered tab selections are rejected while leaving the card pending.
          const noAlways = await Effect.runPromise(
            service
              .respondApproval(DESKTOP_CLIENT, {
                requestId: tabReqId,
                decision: "always_allow",
                browserId: "chrome",
                targetId: "tab-1",
                expectedOrigin: "https://app.example.com",
              })
              .pipe(Effect.flip),
          );
          expect(noAlways.code).toBe("INVALID_APPROVAL_DECISION");

          const tampered = await Effect.runPromise(
            service
              .respondApproval(DESKTOP_CLIENT, {
                requestId: tabReqId,
                decision: "allow_thread",
                browserId: "chrome",
                targetId: "tab-1",
                expectedOrigin: "https://evil.example.com",
              })
              .pipe(Effect.flip),
          );
          expect(tampered.code).toBe("INVALID_TAB_SELECTION");

          // Trusted approval attaches tab-1 and returns ONLY tab-1 to Agent A.
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: tabReqId,
              decision: "allow_thread",
              browserId: "chrome",
              targetId: "tab-1",
              expectedOrigin: "https://app.example.com",
            }),
          );
          const connected = await connectPromise;
          expect(connected.isError).toBe(false);
          const grantId = String(connected.structuredContent?.grantId ?? "");
          expect(grantId).toMatch(/^cgrant_/);
          expect(connected.structuredContent?.targetId).toBe("tab-1");
          expect(String(connected.structuredContent?.quickStart ?? "")).toContain(
            "expectedGeneration",
          );
          expect(String(connected.structuredContent?.quickStart ?? "")).toContain("chrome_release");
          expect(connected.content[0]?.text).not.toContain("billing.example.com");

          // Agent B in the SAME room cannot use Agent A's grantId.
          const stolen = await callMcpTool(mcpUrl, credB.token, "chrome_snapshot", { grantId });
          expect(stolen.isError).toBe(true);
          expect(stolen.structuredContent?.code).toBe("GRANT_MISMATCH");

          // Pause works from ANY authenticated client (emergency brake); Resume requires a trusted client.
          const paused = await Effect.runPromise(
            service.pauseGrant(SAME_MACHINE_BROWSER_CLIENT, { grantId, paused: true }),
          );
          expect(paused.paused).toBe(true);

          const untrustedResume = await Effect.runPromise(
            service
              .pauseGrant(SAME_MACHINE_BROWSER_CLIENT, { grantId, paused: false })
              .pipe(Effect.flip),
          );
          expect(untrustedResume.code).toBe("UNTRUSTED_APPROVAL_CLIENT");

          const resumed = await Effect.runPromise(
            service.pauseGrant(DESKTOP_CLIENT, { grantId, paused: false }),
          );
          expect(resumed.paused).toBe(false);

          // chrome_screenshot returns a native MCP image block.
          const chromeShot = await callMcpTool(mcpUrl, credA.token, "chrome_screenshot", {
            grantId,
          });
          expect(chromeShot.isError).toBe(false);
          const img = chromeShot.content.find((b) => b.type === "image");
          expect(img?.mimeType).toBe("image/png");
          expect(img?.data).toBe(TINY_PNG_BASE64);

          // chrome_release detaches cleanly.
          const released = await callMcpTool(mcpUrl, credA.token, "chrome_release", { grantId });
          expect(released.isError).toBe(false);
          expect(bridge.grants.size).toBe(0);

          // allow_once on a Chrome tab permits read-only snapshot then revokes after 1 mutating click.
          const onceConnect = callMcpTool(mcpUrl, credA.token, "chrome_connect", {});
          let onceReqId = "";
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = state.pendingApprovals[0];
            if (req && req.kind === "chrome_tab" && req.phase !== "connecting") {
              onceReqId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: onceReqId,
              decision: "allow_once",
              browserId: "chrome",
              targetId: "tab-1",
              expectedOrigin: "https://app.example.com",
            }),
          );
          const onceRes = await onceConnect;
          const onceGrantId = String(onceRes.structuredContent?.grantId ?? "");
          const readSnap = await callMcpTool(mcpUrl, credA.token, "chrome_snapshot", {
            grantId: onceGrantId,
          });
          expect(readSnap.isError).toBe(false);
          expect(bridge.grants.has(onceGrantId)).toBe(true);

          // Two concurrent mutating ops under allow_once: only ONE reaches the desktop bridge.
          const beforeOps = bridge.calls.filter((c) => c.route === "/v1/chrome/op").length;
          const [click1, click2] = await Promise.all([
            callMcpTool(mcpUrl, credA.token, "chrome_click", {
              grantId: onceGrantId,
              ref: "e1",
              expectedGeneration: 1,
            }),
            callMcpTool(mcpUrl, credA.token, "chrome_click", {
              grantId: onceGrantId,
              ref: "e2",
              expectedGeneration: 1,
            }),
          ]);
          const outcomes = [click1, click2];
          expect(outcomes.filter((r) => r.isError === false)).toHaveLength(1);
          expect(outcomes.filter((r) => r.isError === true)).toHaveLength(1);
          expect(outcomes.find((r) => r.isError === true)?.structuredContent?.code).toBe(
            "GRANT_REVOKED",
          );
          const afterOps = bridge.calls.filter((c) => c.route === "/v1/chrome/op").length;
          expect(afterOps - beforeOps).toBe(1);
          expect(bridge.grants.has(onceGrantId)).toBe(false);

          // An unknown or locally revoked grantId is rejected immediately without reaching desktop.
          const opsBeforeUnknown = bridge.calls.filter((c) => c.route === "/v1/chrome/op").length;
          const staleOp = await callMcpTool(mcpUrl, credA.token, "chrome_snapshot", {
            grantId: onceGrantId,
          });
          expect(staleOp.isError).toBe(true);
          expect(staleOp.structuredContent?.code).toBe("GRANT_REVOKED");
          expect(bridge.calls.filter((c) => c.route === "/v1/chrome/op").length).toBe(
            opsBeforeUnknown,
          );
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(keyA, credA.generation));
          await Effect.runPromise(mcpSessionRegistry.revoke(keyB, credB.generation));
        }
      },
    );
  });

  it("renews active grant leases on heartbeat and revokes grants + pending approvals immediately when an MCP session stops", async () => {
    await withComputerTestHarness(
      {
        settings: {
          enableComputerUse: true,
          computerAlwaysAllowedApps: ["com.apple.TextEdit"],
        },
        serviceOptions: {
          heartbeatInterval: Duration.millis(40),
        },
      },
      async ({ mcpUrl, bridge, service }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );

        // Register an active grant via always-allowed TextEdit.
        const snap = await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
          bundleId: "com.apple.TextEdit",
          pid: 4242,
          windowId: 101,
        });
        expect(snap.isError).toBe(false);
        expect(bridge.grants.size).toBe(1);

        // Wait for at least one lease heartbeat renewal while session is live.
        await waitFor(() => bridge.calls.some((c) => c.route === "/v1/grants/renew"));

        // Also open a pending approval for another app so revocation cancels BOTH active grants and pending approvals.
        const pendingCall = callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
          bundleId: "com.apple.Notes",
          pid: 5555,
          windowId: 77,
        });
        await waitFor(async () => {
          const state = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          return state.pendingApprovals.length === 1;
        });

        // Revoking the MCP session cancels pending approvals and sends /v1/grants/revoke-session immediately.
        await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));

        const cancelled = await pendingCall;
        expect(cancelled.isError).toBe(true);
        expect(cancelled.structuredContent?.code).toBe("SESSION_STOPPED");

        await waitFor(
          () =>
            bridge.calls.some((c) => c.route === "/v1/grants/revoke-session") &&
            bridge.grants.size === 0,
        );
      },
    );
  });

  it("maps native tool inputs cleanly to the Swift helper wire protocol and bounds scroll deltas", async () => {
    await withComputerTestHarness(
      {
        settings: {
          enableComputerUse: true,
          computerAlwaysAllowedApps: ["com.apple.TextEdit"],
        },
      },
      async ({ mcpUrl, bridge }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // includeHidden forwards to /v1/computer/apps
          const appsRes = await callMcpTool(mcpUrl, cred.token, "computer_apps", {
            includeHidden: true,
          });
          expect(appsRes.isError).toBe(false);
          expect(String(appsRes.structuredContent?.quickStart ?? "")).toContain(
            "USER_TOOK_CONTROL",
          );
          expect(
            bridge.calls.find((c) => c.route === "/v1/computer/apps")?.body.includeHidden,
          ).toBe(true);

          // ocr: true maps to includeOcr: true for Swift AccessibilityEngine
          const snapRes = await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            ocr: true,
          });
          expect(snapRes.isError).toBe(false);
          const snapCall = bridge.calls.find((c) => c.route === "/v1/computer/snapshot");
          expect((snapCall?.body.params as Record<string, unknown>)?.includeOcr).toBe(true);

          // String snapshotId ("snap_1") validates cleanly on click and type
          const clickRes = await callMcpTool(mcpUrl, cred.token, "computer_click", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            ref: "e1",
            snapshotId: "snap_1",
          });
          expect(clickRes.isError).toBe(false);

          const typeRes = await callMcpTool(mcpUrl, cred.token, "computer_type", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            ref: "e2",
            snapshotId: "snap_1",
            text: "Hello",
          });
          expect(typeRes.isError).toBe(false);

          // computer_drag maps from/to -> fromPoint/toPoint
          const dragRes = await callMcpTool(mcpUrl, cred.token, "computer_drag", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            from: { x: 10, y: 20 },
            to: { x: 80, y: 90 },
          });
          expect(dragRes.isError).toBe(false);
          const dragCall = bridge.calls.find(
            (c) => c.route === "/v1/computer/action" && c.body.action === "drag",
          );
          expect(dragCall?.body.params).toMatchObject({
            fromPoint: { x: 10, y: 20 },
            toPoint: { x: 80, y: 90 },
          });

          // computer_app packs x/y/width/height into bounds
          const resizeRes = await callMcpTool(mcpUrl, cred.token, "computer_app", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            action: "resize",
            width: 800,
            height: 600,
          });
          expect(resizeRes.isError).toBe(false);
          const appCall = bridge.calls.find(
            (c) => c.route === "/v1/computer/action" && c.body.action === "app",
          );
          expect(appCall?.body.params).toMatchObject({
            action: "resize",
            bounds: { width: 800, height: 600 },
          });

          // Out-of-bounds scroll delta fails schema validation before reaching Swift
          const hugeScroll = await callMcpTool(mcpUrl, cred.token, "computer_scroll", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            deltaY: 1e30,
          });
          expect(hugeScroll.isError).toBe(true);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("handles atomic concurrent app-list updates and publishes background/foreground mode + lastAction", async () => {
    await withComputerTestHarness(
      {
        settings: {
          enableComputerUse: true,
          enableChromeControl: true,
          computerAlwaysAllowedApps: ["com.apple.TextEdit"],
          computerBlockedApps: [],
        },
      },
      async ({ mcpUrl, service, settingsService }) => {
        // Untrusted browser client cannot mutate app lists.
        const untrusted = await Effect.runPromise(
          service
            .updateAppList(SAME_MACHINE_BROWSER_CLIENT, {
              list: "blocked",
              operation: "add",
              bundleId: "com.example.Mail",
            })
            .pipe(Effect.flip),
        );
        expect(untrusted.code).toBe("UNTRUSTED_APPROVAL_CLIENT");

        // Browser & hard-blocked bundles cannot be added to always_allowed.
        const noBrowser = await Effect.runPromise(
          service
            .updateAppList(DESKTOP_CLIENT, {
              list: "always_allowed",
              operation: "add",
              bundleId: "org.chromium.Chromium",
            })
            .pipe(Effect.flip),
        );
        expect(noBrowser.code).toBe("WHOLE_BROWSER_ALWAYS_ALLOW_FORBIDDEN");

        const no1p = await Effect.runPromise(
          service
            .updateAppList(DESKTOP_CLIENT, {
              list: "always_allowed",
              operation: "add",
              bundleId: "com.1password.1password",
            })
            .pipe(Effect.flip),
        );
        expect(no1p.code).toBe("TARGET_BLOCKED");

        // Concurrent adds from desktop and paired phone preserve BOTH blocked apps atomically.
        await Promise.all([
          Effect.runPromise(
            service.updateAppList(DESKTOP_CLIENT, {
              list: "blocked",
              operation: "add",
              bundleId: "com.example.Mail",
            }),
          ),
          Effect.runPromise(
            service.updateAppList(REMOTE_PHONE_CLIENT, {
              list: "blocked",
              operation: "add",
              bundleId: "com.example.Bank",
            }),
          ),
        ]);
        const afterConcurrent = await Effect.runPromise(settingsService.getSettings);
        expect(afterConcurrent.computerBlockedApps).toEqual([
          "com.example.Mail",
          "com.example.Bank",
        ]);

        // Live control status tracks lastMode and lastAction for active grants.
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            ocr: true,
          });
          const afterSnap = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(afterSnap.activeGrants[0]?.lastMode).toBe("background");
          expect(afterSnap.activeGrants[0]?.lastAction).toBe("Reading window with OCR");

          await callMcpTool(mcpUrl, cred.token, "computer_press", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            key: "Enter",
            actionLabel: "Entering OTP 987654 https://secret.example/reset?token=abc",
          });
          const afterPress = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(afterPress.activeGrants[0]?.lastMode).toBe("foreground");
          expect(afterPress.activeGrants[0]?.lastAction).toBe("Pressing Enter");

          // Bare single-character key presses never echo the character into the live strip.
          await callMcpTool(mcpUrl, cred.token, "computer_press", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            key: "7",
          });
          const afterDigitPress = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(afterDigitPress.activeGrants[0]?.lastAction).toBe("Pressing key");

          // Blocking TextEdit atomically removes it from always_allowed AND revokes its active grant.
          const afterBlock = await Effect.runPromise(
            service.updateAppList(DESKTOP_CLIENT, {
              list: "blocked",
              operation: "add",
              bundleId: "com.apple.TextEdit",
            }),
          );
          expect(afterBlock.computerAlwaysAllowedApps).toEqual([]);
          expect(afterBlock.computerBlockedApps).toContain("com.apple.TextEdit");
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            return state.activeGrants.length === 0;
          });

          // Blocking Chrome revokes active Chrome tab grants and blocks new tab connections.
          const pendingTabConnect = callMcpTool(mcpUrl, cred.token, "chrome_connect", {
            browserId: "chrome",
          });
          let chromeRequestId = "";
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = state.pendingApprovals.find(
              (r) => r.kind === "chrome_tab" && r.phase !== "connecting",
            );
            if (req) {
              chromeRequestId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: chromeRequestId,
              decision: "allow_thread",
              browserId: "chrome",
              targetId: "tab-1",
              expectedOrigin: "https://app.example.com",
            }),
          );
          const connectedTab = await pendingTabConnect;
          expect(connectedTab.isError).toBe(false);
          const connectedGrantId = String(connectedTab.structuredContent?.grantId ?? "");
          expect(connectedGrantId.length).toBeGreaterThan(0);

          await Effect.runPromise(
            service.updateAppList(DESKTOP_CLIENT, {
              list: "blocked",
              operation: "add",
              bundleId: "com.google.Chrome",
            }),
          );
          await waitFor(async () => {
            const state = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            return state.activeGrants.length === 0;
          });

          const blockedTabOp = await callMcpTool(mcpUrl, cred.token, "chrome_snapshot", {
            grantId: connectedGrantId,
          });
          expect(blockedTabOp.isError).toBe(true);
          expect(blockedTabOp.structuredContent?.code).toBe("GRANT_REVOKED");

          const blockedTabConnect = await callMcpTool(mcpUrl, cred.token, "chrome_connect", {
            browserId: "chrome",
          });
          expect(blockedTabConnect.isError).toBe(true);
          expect(blockedTabConnect.structuredContent?.code).toBe("TARGET_BLOCKED");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("does not let an older overlapping action overwrite mode of a newer action on the same grant", async () => {
    let releaseClick!: () => void;
    const clickGate = new Promise<void>((resolve) => {
      releaseClick = resolve;
    });
    let clickStarted!: () => void;
    const clickStartedPromise = new Promise<void>((resolve) => {
      clickStarted = resolve;
    });

    await withComputerTestHarness(
      {
        settings: {
          enableComputerUse: true,
          computerAlwaysAllowedApps: ["com.apple.TextEdit"],
        },
        bridgeOverrides: {
          "/v1/computer/action": async () => {
            clickStarted();
            await clickGate;
            return {
              payload: {
                ok: true,
                result: { mode: "foreground_cgevent" },
              },
            };
          },
        },
      },
      async ({ mcpUrl, service }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // Start an AX ref click (starts in background mode, later falls back to foreground_cgevent).
          const pendingClick = callMcpTool(mcpUrl, cred.token, "computer_click", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
            ref: "ax_1",
          });
          await clickStartedPromise;

          // While the click is still in flight, take a screenshot (background mode).
          const shot = await callMcpTool(mcpUrl, cred.token, "computer_screenshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
          });
          expect(shot.isError).toBe(false);

          // Now finish the older click with foreground_cgevent fallback.
          releaseClick();
          const clickRes = await pendingClick;
          expect(clickRes.isError).toBe(false);

          const state = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(state.activeGrants[0]?.lastAction).toBe("Capturing window screenshot");
          expect(state.activeGrants[0]?.lastMode).toBe("background");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("clears active app grants and overlays on turn end while retaining allow_thread approval until explicit stop, and refreshes probes on enable", async () => {
    await withComputerTestHarness(
      {
        settings: {
          enableComputerUse: false,
          computerAlwaysAllowedApps: [],
        },
        bridgeOverrides: {
          "/v1/overlay/thread-idle": async () => ({
            payload: { ok: true, result: { hidden: true } },
          }),
        },
      },
      async ({ mcpUrl, service, bridge, settingsService }) => {
        // Enabling Mac app control triggers a fresh probe on the desktop bridge immediately.
        const probesBefore = bridge.calls.filter((call) => call.route === "/v1/probe").length;
        await Effect.runPromise(settingsService.updateSettings({ enableComputerUse: true }));
        await waitFor(async () => {
          const probesAfter = bridge.calls.filter((call) => call.route === "/v1/probe").length;
          return probesAfter > probesBefore;
        });

        // notifyThreadTurnEnded is a no-op when no active grant belongs to the thread.
        await Effect.runPromise(service.notifyThreadTurnEnded(THREAD));
        expect(
          bridge.calls.filter((call) => call.route === "/v1/overlay/thread-idle"),
        ).toHaveLength(0);

        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // Approve TextEdit with `allow_thread`.
          const firstShotPromise = callMcpTool(mcpUrl, cred.token, "computer_screenshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
          });
          let requestId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            if (st.pendingApprovals.length > 0) {
              requestId = st.pendingApprovals[0]!.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId,
              decision: "allow_thread",
            }),
          );
          const shot = await firstShotPromise;
          expect(shot.isError).toBe(false);

          // Unrelated thread ending does not affect THREAD's active grant or overlay.
          await Effect.runPromise(
            service.notifyThreadTurnEnded(ThreadId.make("99999999-9999-4999-8999-999999999999")),
          );
          expect(
            bridge.calls.filter((call) => call.route === "/v1/overlay/thread-idle"),
          ).toHaveLength(0);

          // THREAD ending clears the active Mac app grant (and composer bar) and posts /v1/overlay/thread-idle.
          await Effect.runPromise(service.notifyThreadTurnEnded(THREAD));
          const idleCalls = bridge.calls.filter((call) => call.route === "/v1/overlay/thread-idle");
          expect(idleCalls).toHaveLength(1);
          expect(idleCalls[0]?.body).toEqual({ threadId: THREAD });

          const afterTurnState = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(afterTurnState.activeGrants).toHaveLength(0);

          // Follow-up turn in THREAD deduplicates concurrent calls into one grant without prompting again.
          const registersBefore = bridge.calls.filter(
            (call) => call.route === "/v1/grants/register",
          ).length;
          const [secondShotA, secondShotB] = await Promise.all([
            callMcpTool(mcpUrl, cred.token, "computer_screenshot", {
              bundleId: "com.apple.TextEdit",
              pid: 4242,
              windowId: 101,
            }),
            callMcpTool(mcpUrl, cred.token, "computer_screenshot", {
              bundleId: "com.apple.TextEdit",
              pid: 4242,
              windowId: 101,
            }),
          ]);
          expect(secondShotA.isError).toBe(false);
          expect(secondShotB.isError).toBe(false);
          expect(
            bridge.calls.filter((call) => call.route === "/v1/grants/register").length -
              registersBefore,
          ).toBe(1);
          const resumedState = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(resumedState.activeGrants).toHaveLength(1);
          const endedGrantId = resumedState.activeGrants[0]!.grantId;

          // If Stop arrives right after turn-end cleared the composer row, it still drops thread approval.
          await Effect.runPromise(service.notifyThreadTurnEnded(THREAD));
          await Effect.runPromise(
            service.stopGrant({
              grantId: endedGrantId,
              reason: "USER_STOP",
            }),
          );
          const thirdShotPromise = callMcpTool(mcpUrl, cred.token, "computer_screenshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
          });
          let thirdReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            if (st.pendingApprovals.length > 0) {
              thirdReqId = st.pendingApprovals[0]!.requestId;
              return true;
            }
            return false;
          });
          expect(thirdReqId).not.toBe("");
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: thirdReqId,
              decision: "allow_thread",
            }),
          );
          expect((await thirdShotPromise).isError).toBe(false);

          // If the desktop already revoked the grant (for example via the Stop pill) before turn end,
          // notifyThreadTurnEnded observes `revoked: false` and drops the thread approval too.
          const beforePillStopState = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          bridge.grants.delete(beforePillStopState.activeGrants[0]!.grantId);
          await Effect.runPromise(service.notifyThreadTurnEnded(THREAD));

          const fourthShotPromise = callMcpTool(mcpUrl, cred.token, "computer_screenshot", {
            bundleId: "com.apple.TextEdit",
            pid: 4242,
            windowId: 101,
          });
          let fourthReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            if (st.pendingApprovals.length > 0) {
              fourthReqId = st.pendingApprovals[0]!.requestId;
              return true;
            }
            return false;
          });
          expect(fourthReqId).not.toBe("");
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: fourthReqId,
              decision: "deny",
            }),
          );
          expect((await fourthShotPromise).isError).toBe(true);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("publishes Chrome connecting phase before tabs load, supports cancelling mid-connect, and disconnects warm Chrome connections", async () => {
    let tabsGateResolve: (() => void) | null = null;
    let tabsGate = new Promise<void>((resolve) => {
      tabsGateResolve = resolve;
    });
    let tabsStartedResolve: (() => void) | null = null;
    let tabsStarted = new Promise<void>((resolve) => {
      tabsStartedResolve = resolve;
    });
    let connectedOnDesktop = false;
    let availableBrowser = { id: "edge", label: "Microsoft Edge" };

    await withComputerTestHarness(
      {
        settings: { enableChromeControl: true },
        serviceOptions: { platform: "win32" },
        bridgeOverrides: {
          "/v1/chrome/probe": async () => ({
            payload: {
              ok: true,
              result: {
                browsers: [{ ...availableBrowser, status: "ready", port: 9222 }],
                connectedBrowsers: connectedOnDesktop
                  ? [{ id: "chrome", label: "Google Chrome" }]
                  : [],
              },
            },
          }),
          "/v1/chrome/tabs": async () => {
            tabsStartedResolve?.();
            await tabsGate;
            connectedOnDesktop = true;
            return {
              payload: {
                ok: true,
                result: {
                  tabs: [
                    {
                      browserId: "chrome",
                      browserLabel: "Google Chrome",
                      targetId: "tab-1",
                      title: "Dashboard",
                      origin: "https://app.example.com",
                      sanitizedUrl: "https://app.example.com/dashboard",
                    },
                  ],
                  connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                },
              },
            };
          },
          "/v1/chrome/attach": async (body) => {
            connectedOnDesktop = true;
            return {
              payload: {
                ok: true,
                result: {
                  grantId: "cgrant_warm_1",
                  approvedOrigin: String(body.expectedOrigin ?? "https://app.example.com"),
                  expiresAtMs: Date.now() + 15_000,
                  connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                },
              },
            };
          },
          "/v1/chrome/disconnect": async (body) => {
            if (body.idleOnly !== true) {
              connectedOnDesktop = false;
            }
            return {
              payload: {
                ok: true,
                result: {
                  disconnectedCount: 1,
                  connectedBrowsers: connectedOnDesktop
                    ? [{ id: "chrome", label: "Google Chrome" }]
                    : [],
                },
              },
            };
          },
        },
      },
      async ({ mcpUrl, bridge, service }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // 1) Cold connect publishes `phase: "connecting"` immediately before `/v1/chrome/tabs` finishes.
          const cancelledConnect = callMcpTool(mcpUrl, cred.token, "chrome_connect", {
            reason: "Check billing page",
          });
          await tabsStarted;
          let connectingReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals[0];
            if (req && req.kind === "chrome_tab" && req.phase === "connecting") {
              connectingReqId = req.requestId;
              expect(req.connectingBrowserLabel).toBe("Microsoft Edge");
              expect(req.tabs).toEqual([]);
              return true;
            }
            return false;
          });

          // Premature approve while connecting fails with APPROVAL_NOT_READY and keeps the card open.
          const premature = await Effect.runPromise(
            service
              .respondApproval(DESKTOP_CLIENT, {
                requestId: connectingReqId,
                decision: "allow_thread",
                browserId: "chrome",
                targetId: "tab-1",
                expectedOrigin: "https://app.example.com",
              })
              .pipe(Effect.flip),
          );
          expect(premature.code).toBe("APPROVAL_NOT_READY");

          // Cancelling (deny) during `connecting` aborts `/v1/chrome/tabs` and fails cleanly with APPROVAL_DENIED.
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: connectingReqId,
              decision: "deny",
            }),
          );
          tabsGateResolve?.();
          const cancelledRes = await cancelledConnect;
          expect(cancelledRes.isError).toBe(true);
          expect(cancelledRes.structuredContent?.code).toBe("APPROVAL_DENIED");
          expect(
            bridge.calls.some(
              (c) => c.route === "/v1/chrome/disconnect" && c.body.idleOnly === true,
            ),
          ).toBe(true);

          // 2) Second cold connect transitions from `connecting` -> `selecting` once Chrome responds,
          //    tracks `connectedChromeBrowsers`, and `disconnectChrome` tears down both active and warm state.
          tabsGate = new Promise<void>((resolve) => {
            tabsGateResolve = resolve;
          });
          tabsStarted = new Promise<void>((resolve) => {
            tabsStartedResolve = resolve;
          });
          availableBrowser = { id: "chrome", label: "Google Chrome" };
          const connectPromise = callMcpTool(mcpUrl, cred.token, "chrome_connect", {
            browserId: "chrome",
          });
          await tabsStarted;
          let reqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals[0];
            if (req && req.kind === "chrome_tab" && req.phase === "connecting") {
              reqId = req.requestId;
              return true;
            }
            return false;
          });
          tabsGateResolve?.();
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals[0];
            return (
              req?.kind === "chrome_tab" &&
              req.requestId === reqId &&
              req.phase === "selecting" &&
              req.tabs.length === 1 &&
              st.connectedChromeBrowsers?.some((b) => b.id === "chrome") === true
            );
          });

          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: reqId,
              decision: "allow_thread",
              browserId: "chrome",
              targetId: "tab-1",
              expectedOrigin: "https://app.example.com",
            }),
          );
          const connectedRes = await connectPromise;
          expect(connectedRes.isError).toBe(false);

          const beforeDisconnect = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(beforeDisconnect.activeGrants).toHaveLength(1);
          expect(beforeDisconnect.connectedChromeBrowsers).toEqual([
            { id: "chrome", label: "Google Chrome" },
          ]);

          const disconnectRes = await Effect.runPromise(service.disconnectChrome({}));
          expect(disconnectRes.disconnectedCount).toBe(1);
          expect(disconnectRes.connectedChromeBrowsers).toEqual([]);

          const afterDisconnect = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(afterDisconnect.activeGrants).toHaveLength(0);
          expect(afterDisconnect.connectedChromeBrowsers).toEqual([]);

          // 3) Denying one concurrent Chrome picker must NOT send /v1/chrome/disconnect while another picker is waiting.
          tabsGate = new Promise<void>((resolve) => {
            tabsGateResolve = resolve;
          });
          const disconnectsBeforeConcurrent = bridge.calls.filter(
            (c) => c.route === "/v1/chrome/disconnect",
          ).length;
          const pickerA = callMcpTool(mcpUrl, cred.token, "chrome_connect", {
            browserId: "chrome",
            reason: "Task A",
          });
          const pickerB = callMcpTool(mcpUrl, cred.token, "chrome_connect", {
            browserId: "chrome",
            reason: "Task B",
          });
          let reqIdA = "";
          let reqIdB = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const reqA = st.pendingApprovals.find(
              (r) => r.kind === "chrome_tab" && r.phase === "connecting" && r.reason === "Task A",
            );
            const reqB = st.pendingApprovals.find(
              (r) => r.kind === "chrome_tab" && r.phase === "connecting" && r.reason === "Task B",
            );
            if (reqA && reqB) {
              reqIdA = reqA.requestId;
              reqIdB = reqB.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: reqIdA,
              decision: "deny",
            }),
          );
          // Picker B is still pending -> no idle disconnect was sent for Picker A.
          expect(bridge.calls.filter((c) => c.route === "/v1/chrome/disconnect").length).toBe(
            disconnectsBeforeConcurrent,
          );
          tabsGateResolve?.();
          const resA = await pickerA;
          expect(resA.isError).toBe(true);
          expect(resA.structuredContent?.code).toBe("APPROVAL_DENIED");
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            return st.pendingApprovals.some(
              (r) => r.kind === "chrome_tab" && r.requestId === reqIdB && r.phase === "selecting",
            );
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: reqIdB,
              decision: "deny",
            }),
          );
          const resB = await pickerB;
          expect(resB.isError).toBe(true);
          expect(
            bridge.calls.filter((c) => c.route === "/v1/chrome/disconnect").length,
          ).toBeGreaterThan(disconnectsBeforeConcurrent);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("refreshes pending Chrome tab picker candidates on focus (connectedOnly) and explicit Refresh, rejecting untrusted clients", async () => {
    let tabsList: Array<{
      browserId: string;
      browserLabel: string;
      targetId: string;
      title: string;
      origin: string;
      sanitizedUrl: string;
    }> = [];
    const tabCalls: Array<Record<string, unknown>> = [];

    await withComputerTestHarness(
      {
        settings: { enableChromeControl: true },
        bridgeOverrides: {
          "/v1/chrome/tabs": async (body) => {
            tabCalls.push(body);
            return {
              payload: {
                ok: true,
                result: {
                  tabs: tabsList,
                  connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                },
              },
            };
          },
          "/v1/chrome/attach": async (body) => ({
            payload: {
              ok: true,
              result: {
                grantId: "cgrant_refreshed_1",
                approvedOrigin: String(body.expectedOrigin ?? ""),
                expiresAtMs: Date.now() + 15_000,
                connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
              },
            },
          }),
        },
      },
      async ({ mcpUrl, service }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // Even when Chrome starts with 0 eligible tabs (e.g. only chrome://newtab), the picker
          // stays open so the user can open a real page and refresh without restarting the request.
          const connectPromise = callMcpTool(mcpUrl, cred.token, "chrome_connect", {
            browserId: "chrome",
          });
          let reqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals[0];
            if (req && req.kind === "chrome_tab" && req.phase === "selecting") {
              reqId = req.requestId;
              expect(req.tabs).toHaveLength(0);
              return true;
            }
            return false;
          });

          // Untrusted local browser client cannot refresh pending approval tabs.
          const untrusted = await Effect.runPromise(
            service
              .refreshApprovalTabs(SAME_MACHINE_BROWSER_CLIENT, { requestId: reqId })
              .pipe(Effect.flip),
          );
          expect(untrusted.code).toBe("UNTRUSTED_APPROVAL_CLIENT");

          // User opens a brand-new tab in Chrome after clicking Allow.
          tabsList = [
            {
              browserId: "chrome",
              browserLabel: "Google Chrome",
              targetId: "tab-1",
              title: "Dashboard",
              origin: "https://app.example.com",
              sanitizedUrl: "https://app.example.com/dashboard",
            },
            {
              browserId: "chrome",
              browserLabel: "Google Chrome",
              targetId: "tab-new",
              title: "Stripe Docs",
              origin: "https://docs.stripe.com",
              sanitizedUrl: "https://docs.stripe.com/api",
            },
          ];

          // Focus auto-refresh defaults to `connectedOnly: true` (no surprise Chrome prompt).
          const autoRefreshed = await Effect.runPromise(
            service.refreshApprovalTabs(DESKTOP_CLIENT, { requestId: reqId }),
          );
          expect(autoRefreshed.tabs.map((t) => t.targetId)).toEqual(["tab-1", "tab-new"]);
          expect(tabCalls.at(-1)?.connectedOnly).toBe(true);

          // Explicit Refresh button passes `allowReconnect: true` (omits connectedOnly).
          const manualRefreshed = await Effect.runPromise(
            service.refreshApprovalTabs(DESKTOP_CLIENT, {
              requestId: reqId,
              allowReconnect: true,
            }),
          );
          expect(manualRefreshed.tabs).toHaveLength(2);
          expect(tabCalls.at(-1)?.connectedOnly).toBeUndefined();

          // The newly opened tab is now valid for approval and attaches cleanly.
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: reqId,
              decision: "allow_thread",
              browserId: "chrome",
              targetId: "tab-new",
              expectedOrigin: "https://docs.stripe.com",
            }),
          );
          const connected = await connectPromise;
          expect(connected.isError).toBe(false);
          expect(connected.structuredContent?.targetId).toBe("tab-new");
          expect(connected.structuredContent?.origin).toBe("https://docs.stripe.com");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("handles chrome_open_tab approval lifecycle (connecting -> confirming, trust, URL validation, allow_once, ORIGIN_CHANGED) and same-origin chrome_navigate", async () => {
    let releaseConnect!: () => void;
    let connectGate = new Promise<void>((resolve) => {
      releaseConnect = resolve;
    });
    let nextOpenShouldRedirect = false;
    let openCounter = 0;
    const opCalls: Array<Record<string, unknown>> = [];

    await withComputerTestHarness(
      {
        settings: { enableChromeControl: true },
        bridgeOverrides: {
          "/v1/chrome/prepare-open": async (body) => {
            const url = String(body.url ?? "");
            const parsed = new URL(url);
            const origin = `${parsed.protocol}//${parsed.host}`;
            if (body.connect === true) {
              await connectGate;
              return {
                payload: {
                  ok: true,
                  result: {
                    url: parsed.href,
                    origin,
                    displayUrl: `${origin}${parsed.pathname}`,
                    browserId: "chrome",
                    browserLabel: "Google Chrome",
                    alreadyConnected: false,
                    connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                  },
                },
              };
            }
            return {
              payload: {
                ok: true,
                result: {
                  url: parsed.href,
                  origin,
                  displayUrl: `${origin}${parsed.pathname}`,
                  browserId: "chrome",
                  browserLabel: "Google Chrome",
                  alreadyConnected: openCounter > 0,
                  connectedBrowsers:
                    openCounter > 0 ? [{ id: "chrome", label: "Google Chrome" }] : [],
                },
              },
            };
          },
          "/v1/chrome/open-tab": async (body) => {
            if (nextOpenShouldRedirect) {
              return {
                payload: {
                  ok: false,
                  error: {
                    code: "ORIGIN_CHANGED",
                    message:
                      "The opened Chrome tab redirected to a different origin, so Threadlines released control and left the tab open.",
                    retryable: false,
                  },
                },
              };
            }
            openCounter += 1;
            const url = String(body.url ?? "");
            const parsed = new URL(url);
            const origin = `${parsed.protocol}//${parsed.host}`;
            return {
              payload: {
                ok: true,
                result: {
                  grantId: `cgrant_open_${openCounter}`,
                  browserId: "chrome",
                  browserLabel: "Google Chrome",
                  targetId: `target_open_${openCounter}`,
                  approvedOrigin: origin,
                  title: "Stripe Dashboard",
                  sanitizedUrl: `${origin}${parsed.pathname}`,
                  documentGeneration: 2,
                  expiresAtMs: Date.now() + 15_000,
                  connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                },
              },
            };
          },
          "/v1/chrome/op": async (body) => {
            opCalls.push(body);
            const op = body.op as Record<string, unknown>;
            if (op.op === "navigate") {
              const parsed = new URL(String(op.url ?? ""));
              return {
                payload: {
                  ok: true,
                  result: {
                    navigated: true,
                    url: `${parsed.protocol}//${parsed.host}${parsed.pathname}`,
                    title: "Orders",
                    documentGeneration: 3,
                  },
                },
              };
            }
            return {
              payload: {
                ok: true,
                result: {
                  url: "https://dashboard.stripe.com/payments",
                  title: "Stripe Dashboard",
                  documentGeneration: 2,
                  ariaSnapshot: '- heading "Dashboard"',
                },
              },
            };
          },
        },
      },
      async ({ mcpUrl, service, bridge }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // 1. Disallowed URLs fail immediately with zero approval cards raised.
          for (const badUrl of [
            "chrome://settings",
            "file:///etc/passwd",
            "data:text/html,<h1>x</h1>",
            "javascript:alert(1)",
            "https://user:pass@dashboard.stripe.com/",
            "https://app.threadlines.dev/settings",
          ]) {
            const bad = await callMcpTool(mcpUrl, cred.token, "chrome_open_tab", { url: badUrl });
            expect(bad.isError).toBe(true);
          }
          const stAfterBad = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(stAfterBad.pendingApprovals).toHaveLength(0);

          // 2. Cold chrome_open_tab publishes phase="connecting" first, then transitions to phase="confirming".
          const openThreadPromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://dashboard.stripe.com/payments?tab=failed",
            reason: "Inspect failed payments",
          });
          let reqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals[0];
            if (req && req.kind === "chrome_open_tab" && req.phase === "connecting") {
              reqId = req.requestId;
              expect(req.connectingBrowserLabel).toBe("Google Chrome");
              expect(req.origin).toBe("https://dashboard.stripe.com");
              return true;
            }
            return false;
          });

          // Untrusted local browser never sees pending approvals and cannot answer them.
          const untrustedState = await Effect.runPromise(
            service.getState(SAME_MACHINE_BROWSER_CLIENT, { refresh: false }),
          );
          expect(untrustedState.pendingApprovals).toHaveLength(0);

          // Release Chrome connect -> transitions to confirming.
          releaseConnect();
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.requestId === reqId);
            return req?.kind === "chrome_open_tab" && req.phase === "confirming";
          });

          const untrustedAnswer = await Effect.runPromise(
            service
              .respondApproval(SAME_MACHINE_BROWSER_CLIENT, {
                requestId: reqId,
                decision: "allow_thread",
              })
              .pipe(Effect.flip),
          );
          expect(untrustedAnswer.code).toBe("UNTRUSTED_APPROVAL_CLIENT");

          const alwaysRejected = await Effect.runPromise(
            service
              .respondApproval(DESKTOP_CLIENT, {
                requestId: reqId,
                decision: "always_allow",
              })
              .pipe(Effect.flip),
          );
          expect(alwaysRejected.code).toBe("INVALID_APPROVAL_DECISION");

          // Approve for thread -> opens tab, sets "Opened tab" lastAction, returns grantId.
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: reqId,
              decision: "allow_thread",
            }),
          );
          const opened = await openThreadPromise;
          expect(opened.isError).toBe(false);
          const threadGrantId = String(opened.structuredContent?.grantId ?? "");
          expect(threadGrantId).toBe("cgrant_open_1");
          expect(opened.structuredContent?.documentGeneration).toBe(2);
          expect(String(opened.structuredContent?.quickStart ?? "")).toContain("same origin only");

          const activeState = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          const activeGrant = activeState.activeGrants.find((g) => g.grantId === threadGrantId);
          expect(activeGrant?.lastAction).toBe("Opened tab");
          expect(activeGrant?.chromeBrowserLabel).toBe("Google Chrome");

          // 3. chrome_navigate: cross-origin rejected with guidance to use chrome_open_tab; same-origin succeeds without approval.
          const crossNav = await callMcpTool(mcpUrl, cred.token, "chrome_navigate", {
            grantId: threadGrantId,
            url: "https://evil.example.com/phish",
          });
          expect(crossNav.isError).toBe(true);
          expect(crossNav.structuredContent?.code).toBe("CROSS_ORIGIN_NAVIGATION_BLOCKED");
          expect(String(crossNav.structuredContent?.detail ?? "")).toContain("chrome_open_tab");
          expect(opCalls).toHaveLength(0);

          const sameNav = await callMcpTool(mcpUrl, cred.token, "chrome_navigate", {
            grantId: threadGrantId,
            url: "https://dashboard.stripe.com/orders/123",
          });
          expect(sameNav.isError).toBe(false);
          expect(sameNav.structuredContent?.navigated).toBe(true);
          expect(sameNav.structuredContent?.documentGeneration).toBe(3);
          const postNavState = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(
            postNavState.activeGrants.find((g) => g.grantId === threadGrantId)?.lastAction,
          ).toBe("Navigating page");

          // 4. allow_once on chrome_open_tab: cross-origin navigate does NOT consume allow_once;
          //    snapshot works; one same-origin navigate succeeds and auto-revokes the grant.
          connectGate = Promise.resolve();
          const openOncePromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://dashboard.stripe.com/home",
          });
          let onceReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find(
              (r) => r.kind === "chrome_open_tab" && r.phase === "confirming",
            );
            if (req) {
              onceReqId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: onceReqId,
              decision: "allow_once",
            }),
          );
          const onceRes = await openOncePromise;
          expect(onceRes.isError).toBe(false);
          const onceGrantId = String(onceRes.structuredContent?.grantId ?? "");

          // Rejected cross-origin navigate does not consume allow_once.
          const badOnceNav = await callMcpTool(mcpUrl, cred.token, "chrome_navigate", {
            grantId: onceGrantId,
            url: "https://other.example.com/",
          });
          expect(badOnceNav.isError).toBe(true);
          expect(badOnceNav.structuredContent?.code).toBe("CROSS_ORIGIN_NAVIGATION_BLOCKED");

          // Read-only snapshot still works before the single mutation.
          const snapOnce = await callMcpTool(mcpUrl, cred.token, "chrome_snapshot", {
            grantId: onceGrantId,
          });
          expect(snapOnce.isError).toBe(false);

          // Single same-origin navigate succeeds and auto-revokes allow_once.
          const navOnce = await callMcpTool(mcpUrl, cred.token, "chrome_navigate", {
            grantId: onceGrantId,
            url: "https://dashboard.stripe.com/invoices",
          });
          expect(navOnce.isError).toBe(false);
          const secondNavOnce = await callMcpTool(mcpUrl, cred.token, "chrome_navigate", {
            grantId: onceGrantId,
            url: "https://dashboard.stripe.com/customers",
          });
          expect(secondNavOnce.isError).toBe(true);
          expect(secondNavOnce.structuredContent?.code).toBe("GRANT_REVOKED");

          // 5. First-load ORIGIN_CHANGED during open-tab approval closes the card and returns ORIGIN_CHANGED to the agent.
          nextOpenShouldRedirect = true;
          const redirectPromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://dashboard.stripe.com/sso-bounce",
          });
          let redirReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find(
              (r) => r.kind === "chrome_open_tab" && r.phase === "confirming",
            );
            if (req) {
              redirReqId = req.requestId;
              return true;
            }
            return false;
          });
          const redirApprovalErr = await Effect.runPromise(
            service
              .respondApproval(DESKTOP_CLIENT, {
                requestId: redirReqId,
                decision: "allow_thread",
              })
              .pipe(Effect.flip),
          );
          expect(redirApprovalErr.code).toBe("ORIGIN_CHANGED");
          const redirAgentRes = await redirectPromise;
          expect(redirAgentRes.isError).toBe(true);
          expect(redirAgentRes.structuredContent?.code).toBe("ORIGIN_CHANGED");
          const afterRedirState = await Effect.runPromise(
            service.getState(DESKTOP_CLIENT, { refresh: false }),
          );
          expect(afterRedirState.pendingApprovals).toHaveLength(0);
          nextOpenShouldRedirect = false;

          // 6. Denying chrome_open_tab triggers idleOnly disconnect cleanup.
          const disconnectsBeforeDeny = bridge.calls.filter(
            (c) => c.route === "/v1/chrome/disconnect",
          ).length;
          const denyPromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://dashboard.stripe.com/settings",
          });
          let denyReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find(
              (r) => r.kind === "chrome_open_tab" && r.phase === "confirming",
            );
            if (req) {
              denyReqId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: denyReqId,
              decision: "deny",
            }),
          );
          const deniedRes = await denyPromise;
          expect(deniedRes.isError).toBe(true);
          expect(deniedRes.structuredContent?.code).toBe("APPROVAL_DENIED");
          expect(
            bridge.calls.filter((c) => c.route === "/v1/chrome/disconnect").length,
          ).toBeGreaterThan(disconnectsBeforeDeny);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("cancels chrome_open_tab if Stop all fires while preflight is in flight", async () => {
    let enteredPreflight!: () => void;
    const preflightEntered = new Promise<void>((resolve) => {
      enteredPreflight = resolve;
    });
    let releasePreflight!: () => void;
    const preflightGate = new Promise<void>((resolve) => {
      releasePreflight = resolve;
    });
    let connectCalls = 0;

    await withComputerTestHarness(
      {
        settings: { enableChromeControl: true },
        bridgeOverrides: {
          "/v1/chrome/prepare-open": async (body) => {
            if (body.connect === true) {
              connectCalls += 1;
              return { payload: { ok: true, result: { connectedBrowsers: [] } } };
            }
            enteredPreflight();
            await preflightGate;
            return {
              payload: {
                ok: true,
                result: {
                  url: "https://dashboard.stripe.com/home",
                  origin: "https://dashboard.stripe.com",
                  displayUrl: "https://dashboard.stripe.com/home",
                  browserId: "chrome",
                  browserLabel: "Google Chrome",
                  alreadyConnected: false,
                  connectedBrowsers: [],
                },
              },
            };
          },
        },
      },
      async ({ mcpUrl, service }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          const openPromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://dashboard.stripe.com/home",
          });
          await preflightEntered;
          await Effect.runPromise(service.stopAll({ reason: "USER_STOPPED" }));
          releasePreflight();
          const res = await openPromise;
          expect(res.isError).toBe(true);
          expect(res.structuredContent?.code).toBe("USER_STOPPED");
          expect(connectCalls).toBe(0);
          const st = await Effect.runPromise(service.getState(DESKTOP_CLIENT, { refresh: false }));
          expect(st.pendingApprovals).toHaveLength(0);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("handles same-tab chrome_redirect confirmation on open_tab, navigate, and snapshot without leaking denied destinations", async () => {
    let attachCount = 0;
    type RedirectSpec = {
      readonly browserId: string;
      readonly browserLabel: string;
      readonly targetId: string;
      readonly fromOrigin: string;
      readonly toOrigin: string;
      readonly toDisplayUrl: string;
    };
    let openShouldRedirectTo: RedirectSpec | null = {
      browserId: "chrome",
      browserLabel: "Google Chrome",
      targetId: "tab_stripe_1",
      fromOrigin: "https://stripe.com",
      toOrigin: "https://docs.stripe.com",
      toDisplayUrl: "https://docs.stripe.com/",
    };
    let nextNavRedirectTo: RedirectSpec | null = null;
    let nextSnapRedirectTo: RedirectSpec | null = null;
    let nextClickRedirectTo: RedirectSpec | null = null;
    const opCalls: Array<{ grantId: string; op: Record<string, unknown> }> = [];

    await withComputerTestHarness(
      {
        settings: { enableChromeControl: true },
        bridgeOverrides: {
          "/v1/chrome/prepare-open": async (body) => {
            const parsed = new URL(String(body.url ?? "https://stripe.com/docs"));
            const origin = `${parsed.protocol}//${parsed.host}`;
            return {
              payload: {
                ok: true,
                result: {
                  url: parsed.href,
                  origin,
                  displayUrl: `${origin}${parsed.pathname}`,
                  browserId: "chrome",
                  browserLabel: "Google Chrome",
                  alreadyConnected: true,
                  connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                },
              },
            };
          },
          "/v1/chrome/open-tab": async () => {
            if (openShouldRedirectTo !== null) {
              return {
                payload: {
                  ok: false,
                  error: {
                    code: "ORIGIN_CHANGED",
                    message:
                      "The opened Chrome tab redirected to a different origin, so Threadlines released control and left the tab open.",
                    retryable: false,
                    redirect: openShouldRedirectTo,
                  },
                },
              };
            }
            return {
              payload: {
                ok: true,
                result: {
                  grantId: "cgrant_direct",
                  browserId: "chrome",
                  browserLabel: "Google Chrome",
                  targetId: "tab_direct",
                  approvedOrigin: "https://stripe.com",
                  title: "Stripe",
                  sanitizedUrl: "https://stripe.com/",
                  documentGeneration: 1,
                  expiresAtMs: Date.now() + 15_000,
                },
              },
            };
          },
          "/v1/chrome/attach": async (body) => {
            attachCount += 1;
            const origin = String(body.expectedOrigin ?? "");
            return {
              payload: {
                ok: true,
                result: {
                  grantId: `cgrant_follow_${attachCount}`,
                  approvedOrigin: origin,
                  title: `Followed ${new URL(origin).host}`,
                  sanitizedUrl: `${origin}/`,
                  documentGeneration: 1,
                  expiresAtMs: Date.now() + 15_000,
                  connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                },
              },
            };
          },
          "/v1/chrome/op": async (body) => {
            const grantId = String(body.grantId ?? "");
            const op = body.op as Record<string, unknown>;
            opCalls.push({ grantId, op });
            if (op.op === "navigate" && nextNavRedirectTo !== null) {
              const redirect = nextNavRedirectTo;
              nextNavRedirectTo = null;
              return {
                payload: {
                  ok: false,
                  error: {
                    code: "ORIGIN_CHANGED",
                    message: "The Chrome tab redirected to a different origin.",
                    retryable: false,
                    redirect,
                  },
                },
              };
            }
            if (op.op === "snapshot" && nextSnapRedirectTo !== null) {
              const redirect = nextSnapRedirectTo;
              nextSnapRedirectTo = null;
              return {
                payload: {
                  ok: false,
                  error: {
                    code: "ORIGIN_CHANGED",
                    message: "The Chrome tab navigated to a different origin.",
                    retryable: false,
                    redirect,
                  },
                },
              };
            }
            if (op.op === "click" && nextClickRedirectTo !== null) {
              const redirect = nextClickRedirectTo;
              nextClickRedirectTo = null;
              return {
                payload: {
                  ok: false,
                  error: {
                    code: "ORIGIN_CHANGED",
                    message: "The Chrome tab navigated to a different origin.",
                    retryable: false,
                    redirect,
                  },
                },
              };
            }
            return {
              payload: {
                ok: true,
                result: {
                  url: "https://docs.stripe.com/",
                  title: "Stripe Docs",
                  documentGeneration: 1,
                  ariaSnapshot: '- heading "Stripe Documentation"',
                },
              },
            };
          },
        },
      },
      async ({ mcpUrl, service }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // 1. chrome_open_tab("https://stripe.com/docs") redirects to docs.stripe.com ->
          //    raises a chrome_redirect card on the SAME tab -> Follow re-attaches without error.
          const openPromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://stripe.com/docs",
            reason: "Read Stripe docs",
          });
          let openReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find(
              (r) => r.kind === "chrome_open_tab" && r.phase === "confirming",
            );
            if (req) {
              openReqId = req.requestId;
              return true;
            }
            return false;
          });
          // Answering open_tab returns cleanly (no red error banner) while redirect card takes over.
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: openReqId,
              decision: "allow_thread",
            }),
          );

          let redirReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req && req.kind === "chrome_redirect") {
              redirReqId = req.requestId;
              expect(req.fromOrigin).toBe("https://stripe.com");
              expect(req.toOrigin).toBe("https://docs.stripe.com");
              return true;
            }
            return false;
          });

          // Untrusted client cannot see or answer chrome_redirect; always_allow is rejected.
          const untrustedState = await Effect.runPromise(
            service.getState(SAME_MACHINE_BROWSER_CLIENT, { refresh: false }),
          );
          expect(untrustedState.pendingApprovals).toHaveLength(0);
          const untrustedErr = await Effect.runPromise(
            service
              .respondApproval(SAME_MACHINE_BROWSER_CLIENT, {
                requestId: redirReqId,
                decision: "allow_thread",
              })
              .pipe(Effect.flip),
          );
          expect(untrustedErr.code).toBe("UNTRUSTED_APPROVAL_CLIENT");
          const alwaysErr = await Effect.runPromise(
            service
              .respondApproval(DESKTOP_CLIENT, {
                requestId: redirReqId,
                decision: "always_allow",
              })
              .pipe(Effect.flip),
          );
          expect(alwaysErr.code).toBe("INVALID_APPROVAL_DECISION");

          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: redirReqId,
              decision: "allow_thread",
              browserId: "chrome",
              expectedOrigin: "https://docs.stripe.com",
            }),
          );
          const opened = await openPromise;
          expect(opened.isError).toBe(false);
          expect(opened.structuredContent?.targetId).toBe("tab_stripe_1");
          expect(opened.structuredContent?.origin).toBe("https://docs.stripe.com");
          const firstGrantId = String(opened.structuredContent?.grantId ?? "");
          expect(firstGrantId).toBe("cgrant_follow_1");

          // 2. Same-tab redirect during chrome_navigate -> Follow -> returns navigated: true
          //    with updated grantId, and old grantId transparently aliases to the new grant.
          nextNavRedirectTo = {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_stripe_1",
            fromOrigin: "https://docs.stripe.com",
            toOrigin: "https://accounts.google.com",
            toDisplayUrl: "https://accounts.google.com/signin",
          };
          const navPromise = callMcpTool(mcpUrl, cred.token, "chrome_navigate", {
            grantId: firstGrantId,
            url: "https://docs.stripe.com/login",
          });
          let navRedirId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req) {
              navRedirId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: navRedirId,
              decision: "allow_thread",
            }),
          );
          const navRes = await navPromise;
          expect(navRes.isError).toBe(false);
          expect(navRes.structuredContent?.navigated).toBe(true);
          expect(navRes.structuredContent?.grantId).toBe("cgrant_follow_2");
          expect(navRes.structuredContent?.origin).toBe("https://accounts.google.com");

          // 3. Snapshot using OLD grantId resolves via alias; if that snapshot discovers a
          //    redirect back to docs.stripe.com, Follow retries the snapshot on the new grant!
          nextSnapRedirectTo = {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_stripe_1",
            fromOrigin: "https://accounts.google.com",
            toOrigin: "https://docs.stripe.com",
            toDisplayUrl: "https://docs.stripe.com/dashboard",
          };
          const snapPromise = callMcpTool(mcpUrl, cred.token, "chrome_snapshot", {
            grantId: firstGrantId,
          });
          let snapRedirId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req) {
              snapRedirId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: snapRedirId,
              decision: "allow_thread",
            }),
          );
          const snapRes = await snapPromise;
          expect(snapRes.isError).toBe(false);
          expect(snapRes.structuredContent?.grantId).toBe("cgrant_follow_3");
          expect(snapRes.structuredContent?.origin).toBe("https://docs.stripe.com");
          expect(String(snapRes.structuredContent?.ariaSnapshot ?? "")).toContain(
            "Stripe Documentation",
          );

          // 4. Redirect discovered on a click -> Follow -> NEVER replays click on new origin,
          //    returns STALE_DOCUMENT_REF naming the updated grantId.
          nextClickRedirectTo = {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_stripe_1",
            fromOrigin: "https://docs.stripe.com",
            toOrigin: "https://dashboard.stripe.com",
            toDisplayUrl: "https://dashboard.stripe.com/",
          };
          const clickCallsBefore = opCalls.filter((c) => c.op.op === "click").length;
          const clickPromise = callMcpTool(mcpUrl, cred.token, "chrome_click", {
            grantId: "cgrant_follow_3",
            ref: "e1",
            expectedGeneration: 1,
          });
          let clickRedirId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req) {
              clickRedirId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: clickRedirId,
              decision: "allow_thread",
            }),
          );
          const clickRes = await clickPromise;
          expect(clickRes.isError).toBe(true);
          expect(clickRes.structuredContent?.code).toBe("STALE_DOCUMENT_REF");
          expect(String(clickRes.structuredContent?.detail ?? "")).toContain("cgrant_follow_4");
          // Click was sent once (discovered redirect) and NOT replayed on the new origin.
          expect(opCalls.filter((c) => c.op.op === "click").length).toBe(clickCallsBefore + 1);

          // 5. Denying a chrome_redirect card returns ORIGIN_CHANGED WITHOUT leaking toOrigin!
          openShouldRedirectTo = {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_private_bank",
            fromOrigin: "https://stripe.com",
            toOrigin: "https://private-bank.example.com",
            toDisplayUrl: "https://private-bank.example.com/accounts",
          };
          const deniedOpenPromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://stripe.com/docs",
          });
          let openReq2 = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find(
              (r) => r.kind === "chrome_open_tab" && r.phase === "confirming",
            );
            if (req) {
              openReq2 = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: openReq2,
              decision: "allow_once",
            }),
          );
          let denyRedirId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req) {
              denyRedirId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: denyRedirId,
              decision: "deny",
            }),
          );
          const deniedRes = await deniedOpenPromise;
          expect(deniedRes.isError).toBe(true);
          expect(deniedRes.structuredContent?.code).toBe("ORIGIN_CHANGED");
          expect(JSON.stringify(deniedRes)).not.toContain("private-bank.example.com");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("preserves Follow for unused allow_once grants, avoids false chrome_navigate success on pre-op redirects, follows old grant IDs across heartbeat-ended redirects, and masks settings-cancelled redirects as ORIGIN_CHANGED", async () => {
    let followSeq = 0;
    const revokedOnDesktop = new Set<string>();
    const redirectOnOpByGrant = new Map<
      string,
      {
        readonly browserId: string;
        readonly browserLabel: string;
        readonly targetId: string;
        readonly fromOrigin: string;
        readonly toOrigin: string;
        readonly toDisplayUrl: string;
        readonly occurredBeforeOp?: boolean;
      }
    >();

    await withComputerTestHarness(
      {
        settings: { enableChromeControl: true },
        serviceOptions: { heartbeatInterval: Duration.millis(30) },
        bridgeOverrides: {
          "/v1/chrome/prepare-open": async (body) => {
            const parsed = new URL(String(body.url ?? "https://stripe.com/"));
            const origin = `${parsed.protocol}//${parsed.host}`;
            return {
              payload: {
                ok: true,
                result: {
                  url: parsed.href,
                  origin,
                  displayUrl: parsed.href,
                  browserId: "chrome",
                  browserLabel: "Google Chrome",
                  alreadyConnected: true,
                  connectedBrowsers: [{ id: "chrome", label: "Google Chrome" }],
                },
              },
            };
          },
          "/v1/chrome/open-tab": async (body) => {
            followSeq += 1;
            const grantId = `cgrant_edge_${followSeq}`;
            const origin = String(body.expectedOrigin ?? "https://stripe.com");
            return {
              payload: {
                ok: true,
                result: {
                  grantId,
                  browserId: "chrome",
                  browserLabel: "Google Chrome",
                  targetId: "tab_edge_1",
                  approvedOrigin: origin,
                  title: "Stripe",
                  sanitizedUrl: `${origin}/`,
                  documentGeneration: 1,
                  expiresAtMs: Date.now() + 300_000,
                },
              },
            };
          },
          "/v1/chrome/attach": async (body) => {
            followSeq += 1;
            const grantId = `cgrant_edge_${followSeq}`;
            const origin = String(body.expectedOrigin ?? "https://docs.stripe.com");
            return {
              payload: {
                ok: true,
                result: {
                  grantId,
                  kind: "chrome_tab",
                  approvedOrigin: origin,
                  chromeTargetId: String(body.targetId ?? "tab_edge_1"),
                  title: "Followed Page",
                  sanitizedUrl: `${origin}/`,
                  documentGeneration: 1,
                  expiresAtMs: Date.now() + 300_000,
                },
              },
            };
          },
          "/v1/grants/renew": async (body) => {
            const grantId = String(body.grantId ?? "");
            if (revokedOnDesktop.has(grantId)) {
              return {
                status: 403,
                payload: {
                  ok: false,
                  error: { code: "GRANT_REVOKED", message: "Revoked on desktop." },
                },
              };
            }
            return { payload: { ok: true, result: { expiresAtMs: Date.now() + 300_000 } } };
          },
          "/v1/chrome/op": async (body) => {
            const grantId = String(body.grantId ?? "");
            const pendingRedir = redirectOnOpByGrant.get(grantId);
            if (pendingRedir) {
              redirectOnOpByGrant.delete(grantId);
              return {
                status: 403,
                payload: {
                  ok: false,
                  error: {
                    code: "ORIGIN_CHANGED",
                    message: "Tab redirected to another origin.",
                    retryable: false,
                    redirect: pendingRedir,
                  },
                },
              };
            }
            const op = (body.op ?? {}) as Record<string, unknown>;
            if (op.op === "snapshot") {
              return {
                payload: {
                  ok: true,
                  result: {
                    url: "https://docs.stripe.com/",
                    title: "Followed Page",
                    documentGeneration: 1,
                    ariaSnapshot: '- heading "Followed Page" [ref=e1]',
                  },
                },
              };
            }
            if (op.op === "click") {
              return { payload: { ok: true, result: { clicked: true } } };
            }
            return { payload: { ok: true, result: { ok: true } } };
          },
        },
      },
      async ({ mcpUrl, service, settingsService }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          // 1. Unused allow_once grant: idle redirect before any mutation -> snapshot raises Follow
          //    and preserves allowOnce: true on the followed grant (auto-revoking after 1 click).
          const openOncePromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://stripe.com/",
          });
          let openOnceReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find(
              (r) => r.kind === "chrome_open_tab" && r.phase === "confirming",
            );
            if (req) {
              openOnceReqId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: openOnceReqId,
              decision: "allow_once",
            }),
          );
          const openOnceRes = await openOncePromise;
          expect(openOnceRes.isError).toBe(false);
          const onceGrant1 = String(openOnceRes.structuredContent?.grantId ?? "");
          expect(onceGrant1).toBe("cgrant_edge_1");

          redirectOnOpByGrant.set(onceGrant1, {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_edge_1",
            fromOrigin: "https://stripe.com",
            toOrigin: "https://docs.stripe.com",
            toDisplayUrl: "https://docs.stripe.com/welcome",
            occurredBeforeOp: true,
          });
          const snapOncePromise = callMcpTool(mcpUrl, cred.token, "chrome_snapshot", {
            grantId: onceGrant1,
          });
          let onceFollowId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req) {
              onceFollowId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: onceFollowId,
              decision: "allow_thread",
            }),
          );
          const snapOnceRes = await snapOncePromise;
          expect(snapOnceRes.isError).toBe(false);
          const onceGrant2 = String(snapOnceRes.structuredContent?.grantId ?? "");
          expect(onceGrant2).toBe("cgrant_edge_2");
          // First click succeeds and consumes the preserved allow_once scope; second click fails.
          const firstClick = await callMcpTool(mcpUrl, cred.token, "chrome_click", {
            grantId: onceGrant2,
            ref: "e1",
            expectedGeneration: 1,
          });
          expect(firstClick.isError).toBe(false);
          const secondClick = await callMcpTool(mcpUrl, cred.token, "chrome_click", {
            grantId: onceGrant2,
            ref: "e1",
            expectedGeneration: 1,
          });
          expect(secondClick.isError).toBe(true);
          expect(secondClick.structuredContent?.code).toBe("GRANT_REVOKED");

          // 2. Thread grant: pre-op idle redirect on chrome_navigate (occurredBeforeOp: true) must NOT
          //    return navigated: true after Follow; it must return STALE_DOCUMENT_REF naming the new grant.
          const openThreadPromise = callMcpTool(mcpUrl, cred.token, "chrome_open_tab", {
            url: "https://stripe.com/",
          });
          let openThreadReqId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find(
              (r) => r.kind === "chrome_open_tab" && r.phase === "confirming",
            );
            if (req) {
              openThreadReqId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: openThreadReqId,
              decision: "allow_thread",
            }),
          );
          const openThreadRes = await openThreadPromise;
          const grantA = String(openThreadRes.structuredContent?.grantId ?? "");
          expect(grantA).toBe("cgrant_edge_3");

          redirectOnOpByGrant.set(grantA, {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_edge_1",
            fromOrigin: "https://stripe.com",
            toOrigin: "https://docs.stripe.com",
            toDisplayUrl: "https://docs.stripe.com/intro",
            occurredBeforeOp: true,
          });
          const preRevokedNavPromise = callMcpTool(mcpUrl, cred.token, "chrome_navigate", {
            grantId: grantA,
            url: "https://stripe.com/billing",
          });
          let navFollowId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req) {
              navFollowId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: navFollowId,
              decision: "allow_thread",
            }),
          );
          const preRevokedNavRes = await preRevokedNavPromise;
          expect(preRevokedNavRes.isError).toBe(true);
          expect(preRevokedNavRes.structuredContent?.code).toBe("STALE_DOCUMENT_REF");
          expect(String(preRevokedNavRes.structuredContent?.detail ?? "")).toContain(
            "cgrant_edge_4",
          );

          // 3. Multi-hop idle redirect via heartbeat: grant B (cgrant_edge_4) is revoked on desktop
          //    and heartbeat moves it to recentlyEndedChromeGrants; calling chrome_snapshot with OLD
          //    grantA must still resolve A -> B -> raise Follow -> produce grant C (cgrant_edge_5).
          revokedOnDesktop.add("cgrant_edge_4");
          redirectOnOpByGrant.set("cgrant_edge_4", {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_edge_1",
            fromOrigin: "https://docs.stripe.com",
            toOrigin: "https://dashboard.stripe.com",
            toDisplayUrl: "https://dashboard.stripe.com/home",
            occurredBeforeOp: true,
          });
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            return !st.activeGrants.some((g) => g.grantId === "cgrant_edge_4");
          });
          const hop2SnapPromise = callMcpTool(mcpUrl, cred.token, "chrome_snapshot", {
            grantId: grantA,
          });
          let hop2FollowId = "";
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            const req = st.pendingApprovals.find((r) => r.kind === "chrome_redirect");
            if (req) {
              hop2FollowId = req.requestId;
              return true;
            }
            return false;
          });
          await Effect.runPromise(
            service.respondApproval(DESKTOP_CLIENT, {
              requestId: hop2FollowId,
              decision: "allow_thread",
            }),
          );
          const hop2SnapRes = await hop2SnapPromise;
          expect(hop2SnapRes.isError).toBe(false);
          expect(hop2SnapRes.structuredContent?.grantId).toBe("cgrant_edge_5");
          expect(hop2SnapRes.structuredContent?.origin).toBe("https://dashboard.stripe.com");

          // 4. Cancelling a pending chrome_redirect via Settings flag-off returns destination-free
          //    ORIGIN_CHANGED (never leaking CHROME_CONTROL_DISABLED or toOrigin).
          redirectOnOpByGrant.set("cgrant_edge_5", {
            browserId: "chrome",
            browserLabel: "Google Chrome",
            targetId: "tab_edge_1",
            fromOrigin: "https://dashboard.stripe.com",
            toOrigin: "https://secret-bank.example.com",
            toDisplayUrl: "https://secret-bank.example.com/vault",
            occurredBeforeOp: true,
          });
          const flagOffSnapPromise = callMcpTool(mcpUrl, cred.token, "chrome_snapshot", {
            grantId: "cgrant_edge_5",
          });
          await waitFor(async () => {
            const st = await Effect.runPromise(
              service.getState(DESKTOP_CLIENT, { refresh: false }),
            );
            return st.pendingApprovals.some((r) => r.kind === "chrome_redirect");
          });
          await Effect.runPromise(settingsService.updateSettings({ enableChromeControl: false }));
          const flagOffRes = await flagOffSnapPromise;
          expect(flagOffRes.isError).toBe(true);
          expect(flagOffRes.structuredContent?.code).toBe("ORIGIN_CHANGED");
          expect(JSON.stringify(flagOffRes)).not.toContain("secret-bank.example.com");
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );
  });

  it("counts computer tool schema validation errors separately from ok and runtime errors", async () => {
    const recorded: Array<{
      readonly event: string;
      readonly properties: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    await withComputerTestHarness(
      {
        settings: { enableComputerUse: true, enableChromeControl: true },
        onAnalyticsEvent: (event, properties) => {
          recorded.push({ event, properties });
        },
      },
      async ({ mcpUrl }) => {
        const cred = await Effect.runPromise(
          mcpSessionRegistry.credentialFor({
            sessionKey: THREAD,
            browser: true,
            room: false,
            computer: true,
          }),
        );
        try {
          const ok = await callMcpTool(mcpUrl, cred.token, "computer_apps", {});
          expect(ok.isError).toBe(false);

          const bad = await callMcpTool(mcpUrl, cred.token, "computer_snapshot", {
            bundleId: "com.apple.TextEdit",
          });
          expect(bad.isError).toBe(true);
        } finally {
          await Effect.runPromise(mcpSessionRegistry.revoke(THREAD, cred.generation));
        }
      },
    );

    expect(recorded).toContainEqual({
      event: "computer.tool_calls",
      properties: { tool: "computer_apps", outcome: "ok", count: 1 },
    });
    expect(recorded).toContainEqual({
      event: "computer.tool_calls",
      properties: { tool: "computer_snapshot", outcome: "validation_error", count: 1 },
    });
  });
});
