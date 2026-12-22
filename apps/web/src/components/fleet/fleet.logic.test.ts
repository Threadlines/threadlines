import {
  EnvironmentId,
  type ExecutionEnvironmentDescriptor,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildFleetModel,
  describeComputerLocation,
  describeFleetSummary,
  describeQuietComputers,
  type FleetComputerInput,
  type FleetThreadInput,
  type LinkedDeviceSession,
  linkedDeviceInputs,
  primaryConnectionFrom,
  resolveConnectionLineState,
  savedComputerInput,
  resolveProviderLineState,
} from "./fleet.logic";

const NOW_MS = Date.parse("2026-10-20T12:00:00.000Z");
const MACBOOK = EnvironmentId.make("env-macbook");
const WINDOWS = EnvironmentId.make("env-windows");
const MAC_MINI = EnvironmentId.make("env-mac-mini");
const CLAUDE = ProviderInstanceId.make("claude");
const CODEX = ProviderInstanceId.make("codex");

function computer(
  overrides: Partial<FleetComputerInput> & Pick<FleetComputerInput, "id" | "label">,
): FleetComputerInput {
  return {
    environmentId: overrides.id as EnvironmentId,
    kind: "computer",
    glyph: "monitor",
    connection: "connected",
    route: "network",
    lastSeenAt: null,
    ...overrides,
  };
}

function thread(
  id: string,
  environmentId: EnvironmentId,
  overrides: Partial<FleetThreadInput> = {},
): FleetThreadInput {
  return {
    threadKey: `${environmentId}:${id}`,
    environmentId,
    threadId: ThreadId.make(id),
    title: id,
    projectLabel: "Orbit",
    status: null,
    attention: null,
    sessionLive: false,
    provider: { instanceId: CLAUDE, driverKind: "claudeAgent" },
    modelSelection: null,
    startedByTitle: null,
    startedByComputer: null,
    ...overrides,
  };
}

describe("buildFleetModel", () => {
  const model = buildFleetModel({
    center: computer({ id: MACBOOK, label: "MacBook Pro", kind: "this", route: null }),
    others: [
      computer({ id: WINDOWS, label: "Windows PC" }),
      computer({
        id: MAC_MINI,
        label: "Mac mini",
        connection: "offline",
        lastSeenAt: "2026-10-20T10:00:00.000Z",
      }),
      computer({
        id: "device:phone",
        environmentId: null,
        kind: "device",
        label: "iPhone",
        glyph: "phone",
        connection: "connected",
        route: "relay",
      }),
    ],
    threads: [
      thread("charges", MACBOOK, { attention: "working", sessionLive: true }),
      thread("guard", MACBOOK, { attention: "working", sessionLive: true }),
      // A warm agent with nothing to do still has its node, with no count.
      thread("usage", MACBOOK, {
        sessionLive: true,
        provider: { instanceId: CODEX, driverKind: "codex" },
      }),
      // A cold, quiet thread puts nothing in the graph.
      thread("old", MACBOOK, { provider: { instanceId: null, driverKind: "cursor" } }),
      thread("tests", WINDOWS, {
        attention: "working",
        sessionLive: true,
        provider: { instanceId: CODEX, driverKind: "codex" },
        startedByTitle: "charges",
      }),
      thread("installer", WINDOWS, { attention: "needs-you", sessionLive: true }),
    ],
  });

  it("counts each computer's work and its agents, needs-you first in its list", () => {
    expect(model.center.work).toBe("working");
    expect(model.center.providers.map((provider) => [provider.key, provider.working])).toEqual([
      ["claude", 2],
      ["codex", 0],
    ]);
    // Others by name, so the graph holds still as computers come and go.
    expect(model.others.map((other) => other.label)).toEqual(["iPhone", "Mac mini", "Windows PC"]);
    const windows = model.others.find((other) => other.id === WINDOWS)!;
    // Needs you outranks working on the node: it is what the user must act on.
    expect(windows.work).toBe("needs-you");
    expect(windows.threads.map((entry) => entry.title)).toEqual(["installer", "tests"]);
    expect({ working: model.working, needsYou: model.needsYou }).toEqual({
      working: 3,
      needsYou: 1,
    });
  });

  it("says it in a line, with the quiet computers summed up apart", () => {
    expect(describeFleetSummary(model)).toBe(
      "3 working and 1 needs you, on 2 computers. Mac mini is offline.",
    );
    expect(describeQuietComputers(model.others, NOW_MS)).toBe(
      "iPhone is idle. Mac mini was last seen 2h ago.",
    );
    const mini = model.others.find((other) => other.id === MAC_MINI)!;
    expect(describeComputerLocation(mini, NOW_MS)).toBe("Offline · 2h ago");
    expect(describeComputerLocation(model.center, NOW_MS)).toBe("This computer");
  });

  it("notes a recent freeze or sleep beside a connected computer, for ten minutes", () => {
    const froze = {
      ...model.center,
      recentStall: {
        stall: { id: "a-1", cause: "busy" as const, durationMs: 7_000, agoMs: 0 },
        endedAtMs: NOW_MS - 3 * 60_000,
      },
    };
    expect(describeComputerLocation(froze, NOW_MS)).toBe("This computer · Froze 3 min ago");
    expect(describeComputerLocation(froze, NOW_MS + 8 * 60_000)).toBe("This computer");
    // Gone again: how long it has been gone says more.
    expect(describeComputerLocation({ ...froze, connection: "offline" }, NOW_MS)).not.toMatch(
      /Froze/,
    );
  });

  it("draws a line by its connection first, then by the work at its end", () => {
    const [phone, mini, windows] = model.others;
    expect(resolveConnectionLineState(windows!)).toBe("working");
    expect(resolveConnectionLineState(mini!)).toBe("offline");
    expect(resolveConnectionLineState(phone!)).toBe("connected");
    const windowsClaude = windows!.providers.find((provider) => provider.key === "claude")!;
    expect(resolveProviderLineState(windows!, windowsClaude)).toBe("needs-you");
    const reconnecting = { ...windows!, connection: "reconnecting" as const };
    expect(resolveConnectionLineState(reconnecting)).toBe("reconnecting");
  });

  it("shows this computer down when the app loses its own link, with no dots to its agents", () => {
    const down = buildFleetModel({
      center: computer({
        id: MACBOOK,
        label: "MacBook Pro",
        kind: "this",
        route: null,
        connection: primaryConnectionFrom("reconnecting"),
      }),
      others: [],
      threads: [thread("charges", MACBOOK, { attention: "working", sessionLive: true })],
    });
    expect(describeComputerLocation(down.center, NOW_MS)).toBe("This computer · Reconnecting");
    expect(resolveProviderLineState(down.center, down.center.providers[0]!)).toBe("offline");
    expect(primaryConnectionFrom("error")).toBe("offline");
  });
});

describe("a saved computer whose sign-in ended", () => {
  const record = {
    environmentId: MACBOOK,
    label: "Studio Mac",
    wsBaseUrl: "ws://10.0.0.2:3773/",
    httpBaseUrl: "http://10.0.0.2:3773/",
    createdAt: "2026-10-01T00:00:00.000Z",
    lastConnectedAt: "2026-10-20T10:00:00.000Z",
  };
  const runtime = {
    connectionState: "disconnected",
    authState: "requires-auth",
    lastError: "Your sign-in to Studio Mac has ended. Connect again with a new code.",
    lastErrorAt: null,
    role: null,
    descriptor: null,
    serverConfig: null,
    connectedAt: null,
    disconnectedAt: null,
    route: null,
    waitingToReconnect: false,
    replacedByAnotherWindow: false,
  } as const;

  it("reads as needing a new code, not as offline", () => {
    const input = savedComputerInput(record, runtime);
    expect(input.connection).toBe("needs-code");
    expect(describeComputerLocation(input, NOW_MS)).toBe("Needs a new code");

    const model = buildFleetModel({
      center: computer({ id: "this", label: "This computer", kind: "this" }),
      others: [input],
      threads: [],
    });
    expect(describeFleetSummary(model)).toBe(
      "Nothing is running right now. Studio Mac needs a new code.",
    );
    // Its own row on the page says what to do, so the quiet line leaves it out.
    expect(describeQuietComputers(model.others, NOW_MS)).toBeNull();
    expect(resolveConnectionLineState(model.others[0]!)).toBe("offline");
  });

  it("explains removed access and never offers a retry for a stopped connection", () => {
    const revoked = savedComputerInput(record, {
      ...runtime,
      relayIssue: "access-removed",
      nextRetryAtMs: NOW_MS,
    });
    expect(revoked.problem?.reason).toContain("removed this app's access");
    expect(revoked.problem?.retry).toBeUndefined();
  });

  it("says Disconnected, with nothing wrong and nothing to retry, once the user disconnects it", () => {
    const disconnected = savedComputerInput(
      { ...record, disconnectedByUser: true },
      { ...runtime, nextRetryAtMs: NOW_MS },
    );
    expect(disconnected.connection).toBe("disconnected");
    expect(disconnected.problem ?? null).toBeNull();
    expect(describeComputerLocation(disconnected, NOW_MS)).toBe("Disconnected");
    const model = buildFleetModel({
      center: computer({ id: "this", label: "This computer", kind: "this" }),
      others: [disconnected],
      threads: [],
    });
    expect(describeFleetSummary(model)).toBe("Nothing is running right now.");
    expect(describeQuietComputers(model.others, NOW_MS)).toBeNull();
    expect(resolveConnectionLineState(model.others[0]!)).toBe("offline");
  });

  it("leaves an SSH computer to sign in again when it reconnects", () => {
    const ssh = {
      ...record,
      desktopSsh: { alias: "mac", hostname: "mac", username: null, port: null },
    };
    expect(savedComputerInput(ssh, runtime).connection).toBe("offline");
  });

  it("says Threadlines isn't running on an SSH computer, and what starts it", () => {
    const ssh = {
      ...record,
      desktopSsh: { alias: "devbox", hostname: "devbox", username: null, port: null },
    };
    const { problem } = savedComputerInput(ssh, {
      ...runtime,
      authState: "unknown",
      serverStopped: true,
      nextRetryAtMs: 1_000,
    });
    expect(problem).toEqual({
      reason: `Threadlines isn't running on ${record.label}. Reconnect to start it.`,
      retry: { atMs: 1_000, kind: "check" },
    });
  });

  it("stops needing one as soon as it connects", () => {
    expect(
      savedComputerInput(record, { ...runtime, connectionState: "connected" }).connection,
    ).toBe("connected");
  });
});

describe("savedComputerInput", () => {
  function savedComputer(environmentId: EnvironmentId, label: string, connected: boolean) {
    return savedComputerInput(
      {
        environmentId,
        label,
        wsBaseUrl: `wss://${environmentId}.test/ws`,
        httpBaseUrl: `https://${environmentId}.test`,
        createdAt: "2026-10-01T00:00:00.000Z",
        lastConnectedAt: "2026-10-20T10:00:00.000Z",
      },
      {
        connectionState: connected ? "connected" : "disconnected",
        authState: "authenticated",
        lastError: null,
        lastErrorAt: null,
        role: "owner",
        // Both report the same system name.
        descriptor: {
          label: "Denys's MacBook Pro",
          platform: { os: "darwin", arch: "arm64" },
        } as ExecutionEnvironmentDescriptor,
        serverConfig: null,
        connectedAt: null,
        disconnectedAt: connected ? null : "2026-10-20T10:00:00.000Z",
        route: connected ? "direct" : null,
        waitingToReconnect: false,
        replacedByAnotherWindow: false,
      },
    );
  }

  it("names a computer as the user saved it, everywhere the page says it", () => {
    const model = buildFleetModel({
      center: computer({ id: MACBOOK, label: "MacBook Pro", kind: "this", route: null }),
      others: [
        savedComputer(WINDOWS, "Test PC", true),
        savedComputer(MAC_MINI, "Studio Mac", false),
      ],
      threads: [thread("tests", WINDOWS, { attention: "working", sessionLive: true })],
    });
    expect(model.others.map((other) => other.label)).toEqual(["Studio Mac", "Test PC"]);
    expect(describeFleetSummary(model)).toBe("1 working, on 1 computer. Studio Mac is offline.");
    expect(describeQuietComputers(model.others, NOW_MS)).toBe("Studio Mac was last seen 2h ago.");
    // With no name saved, the one it reports stands in.
    expect(savedComputer(WINDOWS, "  ", true).label).toBe("Denys's MacBook Pro");
  });

  it("keeps a held relay computer offline on the graph and hides stale cached threads", () => {
    const heldRelay = savedComputerInput(
      {
        environmentId: WINDOWS,
        label: "Windows PC",
        wsBaseUrl: "wss://relay.test/ws",
        httpBaseUrl: "https://relay.test",
        createdAt: "2026-10-01T00:00:00.000Z",
        lastConnectedAt: "2026-10-20T10:00:00.000Z",
        relay: {
          version: 2,
          relayOrigin: "https://relay.test",
          hostId: "host-1",
          deviceId: "device-1",
          hostPublicKey: "pk",
        },
      },
      {
        connectionState: "disconnected",
        authState: "authenticated",
        lastError: "Windows PC is offline.",
        lastErrorAt: null,
        role: "owner",
        descriptor: null,
        serverConfig: null,
        connectedAt: null,
        disconnectedAt: "2026-10-20T10:00:00.000Z",
        route: null,
        waitingToReconnect: true,
        replacedByAnotherWindow: false,
      },
    );
    expect(heldRelay.connection).toBe("offline");

    const model = buildFleetModel({
      center: computer({ id: MACBOOK, label: "MacBook Pro", kind: "this", route: null }),
      others: [heldRelay],
      threads: [thread("stale", WINDOWS, { attention: "working", sessionLive: true })],
    });
    expect(model.working).toBe(0);
    expect(model.others[0]?.threads).toEqual([]);
    expect(model.others[0]?.providers).toEqual([]);
  });

  it("formats linked computer recency and reconnecting state when available", () => {
    const linked = computer({
      id: WINDOWS,
      label: "Windows PC",
      kind: "linked",
      linkedWith: "MacBook Pro",
      connection: "offline",
      route: null,
      lastSeenAt: "2026-10-20T10:00:00.000Z",
    });
    expect(describeComputerLocation(linked, NOW_MS)).toBe("Linked with MacBook Pro · 2h ago");
    expect(describeComputerLocation({ ...linked, lastSeenAt: null }, NOW_MS)).toBe(
      "Linked with MacBook Pro",
    );
    expect(describeComputerLocation({ ...linked, connection: "reconnecting" }, NOW_MS)).toBe(
      "Linked with MacBook Pro · Reconnecting",
    );
  });
});

describe("linkedDeviceInputs", () => {
  function session(sessionId: string, overrides: Partial<LinkedDeviceSession> = {}) {
    return {
      sessionId,
      issuedAt: "2026-10-20T10:00:00.000Z",
      subject: "relay-device",
      current: false,
      connected: true,
      lastConnectedAt: null,
      client: { deviceType: "mobile", os: "iOS", browser: "Safari" },
      ...overrides,
    } satisfies LinkedDeviceSession;
  }

  it("draws each phone and tablet session, two with the same name told apart", () => {
    const devices = linkedDeviceInputs(
      [
        session("first-iphone"),
        session("second-iphone", { issuedAt: "2026-10-22T10:00:00.000Z" }),
        // This window, and a desktop browser, are not linked devices.
        session("this-window", { current: true }),
        session("laptop", { client: { deviceType: "desktop" } }),
        session("ipad", {
          subject: "owner",
          connected: false,
          client: { deviceType: "tablet", label: "Studio iPad" },
        }),
      ],
      "relay-device",
    );
    expect(devices.map((device) => [device.id, device.route])).toEqual([
      ["device:first-iphone", "relay"],
      ["device:second-iphone", "relay"],
      ["device:ipad", "network"],
    ]);
    const [first, second, ipad] = devices.map((device) => device.label);
    expect(first).toMatch(/^iOS · Safari \(paired .+\)$/);
    expect(second).toMatch(/^iOS · Safari \(paired .+\)$/);
    expect(first).not.toBe(second);
    expect(ipad).toBe("Studio iPad");
  });
});
