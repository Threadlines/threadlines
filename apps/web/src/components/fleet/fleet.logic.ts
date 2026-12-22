/**
 * The Fleet page's model: every computer this app is connected to, the phones
 * and tablets linked to this one, what runs on each and through which agent.
 * Pure: the page's hook gathers the inputs from the stores, this decides what
 * they say.
 */
import {
  describeComputerStallNote,
  isComputerStallRecent,
  type ReceivedComputerStall,
} from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  ExecutionEnvironmentDescriptor,
  ModelSelection,
  ProviderInstanceId,
  ThreadId,
} from "@threadlines/contracts";

import type {
  SavedEnvironmentRecord,
  SavedEnvironmentRuntimeState,
} from "../../environments/runtime";
import {
  deviceDisplayName,
  deviceDisplayNames,
  deviceOwnName,
  type NamedDevice,
} from "../../deviceNames";
import { formatElapsedDurationLabel } from "../../timestampFormat";
import type { ThreadAttention, ThreadStatusPill } from "../Sidebar.logic";

/**
 * How this app reaches a computer right now.
 *
 * `needs-code`: the computer may well be on, but it no longer accepts this
 * app's sign-in, so only a new code from it connects this app again.
 * `disconnected`: the user disconnected it, and connecting it again is theirs
 * to do. `offline` is a computer that dropped off by itself.
 */
export type FleetConnection =
  | "connected"
  | "reconnecting"
  | "offline"
  | "needs-code"
  | "disconnected";

/** What a computer, a provider or a line has going: the strongest wins. */
export type FleetWork = "needs-you" | "working" | "idle";

export type FleetGlyph = "laptop" | "monitor" | "server" | "phone" | "tablet";

/** How a connected computer or device is reached. */
export type FleetRoute = "network" | "relay" | "ssh" | null;

/** One computer or device, before its threads are counted. */
export interface FleetComputerInput {
  /** The environment id, or `device:<session id>` for a linked phone or tablet. */
  readonly id: string;
  /** Null for a linked device: it runs no threads of its own. */
  readonly environmentId: EnvironmentId | null;
  /**
   * This computer (the center), a computer this app connects to, a computer
   * linked to one of those that this app doesn't connect to (`linked`: its
   * threads are out of sight), or a phone or tablet using this one.
   */
  readonly kind: "this" | "computer" | "linked" | "device";
  readonly label: string;
  /** `linked` only: a computer it is linked with, for "Linked with Mac". */
  readonly linkedWith?: string | null;
  readonly glyph: FleetGlyph;
  readonly connection: FleetConnection;
  readonly problem?: FleetConnectionProblem | null;
  readonly route: FleetRoute;
  /** When it was last connected, for "Offline · 2h ago". */
  readonly lastSeenAt: string | null;
  /** Its latest freeze or sleep, for "Froze 3 min ago" while it is recent. */
  readonly recentStall?: ReceivedComputerStall | null;
  /** A phone or tablet: its sign-in here, which its Rename names. */
  readonly device?: {
    readonly sessionId: string;
    /** Its name as it is, without a "paired" hint. */
    readonly name: string;
    /** What it calls itself, which an empty name goes back to. */
    readonly ownName: string;
  };
}

/** One thread as Fleet reads it. */
export interface FleetThreadInput {
  readonly threadKey: string;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly title: string;
  readonly projectLabel: string | null;
  readonly status: ThreadStatusPill | null;
  readonly attention: ThreadAttention | null;
  /** The thread's agent session is up (warm, or at work). */
  readonly sessionLive: boolean;
  readonly provider: {
    readonly instanceId: ProviderInstanceId | null;
    readonly driverKind: string;
  } | null;
  readonly modelSelection: ModelSelection | null;
  /** The title of the thread whose agent started this one. */
  readonly startedByTitle: string | null;
  /** Where that thread runs, when it is another computer ("Started by … on Mac"). */
  readonly startedByComputer: string | null;
}

/** An agent with live threads on one computer. */
export interface FleetProvider {
  readonly key: string;
  /** The computer it runs on: instance ids only mean something there. */
  readonly environmentId: EnvironmentId | null;
  readonly instanceId: ProviderInstanceId | null;
  readonly driverKind: string;
  readonly working: number;
  readonly needsYou: number;
  readonly work: FleetWork;
}

export interface FleetComputer extends FleetComputerInput {
  readonly working: number;
  readonly needsYou: number;
  readonly work: FleetWork;
  /** One per agent with a live session or live work, in a stable order. */
  readonly providers: readonly FleetProvider[];
  /** The threads that need the user or are working: needs-you first. */
  readonly threads: readonly FleetThreadInput[];
}

export interface FleetModel {
  /** This computer, or on the phone app, the device in hand. */
  readonly center: FleetComputer;
  /** Every other computer and device, by name. */
  readonly others: readonly FleetComputer[];
  readonly working: number;
  readonly needsYou: number;
}

/** The device a session belongs to, as the Fleet page needs it. */
export interface LinkedDeviceSession extends NamedDevice {
  readonly subject: string;
  readonly current: boolean;
  readonly connected: boolean;
  readonly lastConnectedAt: string | null;
}

/** A computer's glyph, from the system it says it runs. */
export function glyphForPlatform(descriptor: ExecutionEnvironmentDescriptor | null): FleetGlyph {
  switch (descriptor?.platform.os) {
    case "darwin":
      return "laptop";
    case "linux":
      return "server";
    default:
      return "monitor";
  }
}

/**
 * Whether this app's sign-in to a saved computer has ended, so connecting it
 * again takes a new code from it. An SSH computer signs itself in again, and
 * one still being added is waiting to be allowed.
 */
export function savedComputerNeedsNewCode(
  record: SavedEnvironmentRecord,
  runtime: SavedEnvironmentRuntimeState | null | undefined,
): boolean {
  const relayLink = record.relay && "version" in record.relay ? record.relay : null;
  return (
    !record.desktopSsh &&
    !relayLink?.pendingRequest &&
    runtime?.connectionState !== "connected" &&
    runtime?.authState === "requires-auth"
  );
}

export const savedComputerStatusLabels: Record<FleetConnection, string | null> = {
  connected: null,
  offline: "Offline",
  reconnecting: "Reconnecting",
  "needs-code": "Needs code",
  disconnected: "Disconnected",
};

export function savedComputerConnection(
  record: SavedEnvironmentRecord,
  runtime: SavedEnvironmentRuntimeState | undefined,
): FleetConnection {
  const connectionState = runtime?.connectionState ?? "disconnected";
  if (record.disconnectedByUser && connectionState !== "connected") return "disconnected";
  // A relay computer parked in an offline hold still offers Stop trying via
  // waitingToReconnect, but reads offline on the graph until an active retry runs.
  const waitingDirect = !record.relay && runtime?.waitingToReconnect === true;
  return connectionState === "connected"
    ? "connected"
    : connectionState === "connecting" || waitingDirect
      ? "reconnecting"
      : savedComputerNeedsNewCode(record, runtime)
        ? "needs-code"
        : "offline";
}

export interface FleetConnectionProblem {
  readonly reason: string;
  readonly retry?: { readonly atMs: number; readonly kind: "relay" | "check" | "socket" };
}

/** Keep raw transport errors on the computer's own page. */
export function savedComputerProblem(
  record: SavedEnvironmentRecord,
  runtime: SavedEnvironmentRuntimeState | null | undefined,
): FleetConnectionProblem | null {
  // Not a problem: the list, the map and its page say "Disconnected".
  if (record.disconnectedByUser) return null;
  if (
    !runtime ||
    runtime.connectionState === "connected" ||
    runtime.connectionState === "connecting"
  ) {
    return null;
  }
  const label = record.label.trim() || runtime.descriptor?.label || "This computer";
  if (runtime.replacedByAnotherWindow) {
    return { reason: `Another window took over the connection to ${label}.` };
  }
  if (runtime.relayIssue === "access-removed") {
    return { reason: `${label} removed this app's access. Get a new code from it to reconnect.` };
  }
  if (runtime.authState === "requires-auth") {
    return record.desktopSsh
      ? { reason: `Your sign-in to ${label} ended. Reconnect to sign in again.` }
      : null;
  }

  if (runtime.retriesPaused) {
    return { reason: `${label} has been offline for 24 hours. Automatic retries paused.` };
  }
  const atMs = runtime.nextRetryAtMs;
  const relay = (reason: string): FleetConnectionProblem =>
    atMs == null ? { reason } : { reason, retry: { atMs, kind: "relay" } };
  switch (runtime.relayIssue) {
    case "host-offline":
      return relay(`${label} is offline. The relay can't reach it.`);
    case "no-route":
      return relay(`Threadlines couldn't reach ${label} over the network or relay.`);
    case "protocol":
      return relay(`The secure connection to ${label} failed.`);
    case "limit":
      return relay(`${label} used its daily relay allowance. It resets at midnight UTC.`);
    case "busy":
      return relay(`The relay is too busy to connect to ${label}.`);
  }
  if (atMs == null) return null;
  if (runtime.serverStopped) {
    return {
      reason: `Threadlines isn't running on ${label}. Reconnect to start it.`,
      retry: { atMs, kind: "check" },
    };
  }
  if (runtime.waitingToReconnect) {
    return { reason: `${label} isn't responding.`, retry: { atMs, kind: "check" } };
  }
  return { reason: `Lost the connection to ${label}.`, retry: { atMs, kind: "socket" } };
}

/**
 * A computer saved under Settings › Connections, with its live connection.
 * It goes by the name the user gave it there, as everywhere else in the app:
 * two computers can share a system name ("Denys's MacBook Pro"). The name it
 * reports for itself stands in only when the record has none.
 */
export function savedComputerInput(
  record: SavedEnvironmentRecord,
  runtime: SavedEnvironmentRuntimeState | undefined,
  recentStall: ReceivedComputerStall | null = null,
): FleetComputerInput {
  return {
    id: record.environmentId,
    environmentId: record.environmentId,
    kind: "computer",
    label: record.label.trim() || runtime?.descriptor?.label || "Computer",
    glyph: glyphForPlatform(runtime?.descriptor ?? null),
    connection: savedComputerConnection(record, runtime),
    problem: savedComputerProblem(record, runtime),
    route:
      runtime?.route === "direct"
        ? "network"
        : runtime?.route === "relay"
          ? "relay"
          : record.desktopSsh
            ? "ssh"
            : null,
    lastSeenAt: runtime?.disconnectedAt ?? record.lastConnectedAt,
    recentStall,
  };
}

/**
 * The phones and tablets with access to this computer, a node per session.
 * Sessions carry no device identity, so two sessions are two devices even
 * when they share a name: two unnamed iPhones must not read as one, and each
 * says when it paired until it's named (deviceDisplayNames).
 */
export function linkedDeviceInputs(
  sessions: ReadonlyArray<LinkedDeviceSession>,
  relaySubject: string,
): FleetComputerInput[] {
  const devices = sessions.filter(
    (session) =>
      !session.current &&
      (session.client.deviceType === "mobile" || session.client.deviceType === "tablet"),
  );
  const names = deviceDisplayNames(devices);
  return devices.map((session): FleetComputerInput => ({
    id: `device:${session.sessionId}`,
    environmentId: null,
    kind: "device",
    label: names.get(session.sessionId) ?? deviceDisplayName(session.client),
    glyph: session.client.deviceType === "tablet" ? "tablet" : "phone",
    connection: session.connected ? "connected" : "offline",
    route: session.subject === relaySubject ? "relay" : "network",
    lastSeenAt: session.lastConnectedAt,
    device: {
      sessionId: session.sessionId,
      name: deviceDisplayName(session.client),
      ownName: deviceOwnName(session.client),
    },
  }));
}

/**
 * This computer's connection, from the app's link to its own server (the
 * state the connection banner shows). Never connected yet reads as
 * reconnecting: the app is still trying.
 */
export function primaryConnectionFrom(
  linkState: "connected" | "connecting" | "error" | "offline" | "reconnecting",
): FleetConnection {
  switch (linkState) {
    case "connected":
      return "connected";
    case "connecting":
    case "reconnecting":
      return "reconnecting";
    case "error":
    case "offline":
      return "offline";
  }
}

function workOf(counts: { readonly working: number; readonly needsYou: number }): FleetWork {
  return counts.needsYou > 0 ? "needs-you" : counts.working > 0 ? "working" : "idle";
}

function compareLabels(left: { readonly label: string }, right: { readonly label: string }) {
  return left.label.localeCompare(right.label, undefined, { sensitivity: "base" });
}

function buildComputer(
  input: FleetComputerInput,
  threads: readonly FleetThreadInput[],
): FleetComputer {
  const own =
    input.environmentId === null || (input.kind === "computer" && input.connection !== "connected")
      ? []
      : threads.filter((thread) => thread.environmentId === input.environmentId);
  const live = own
    .filter((thread) => thread.attention !== null)
    .toSorted(
      (left, right) =>
        Number(right.attention === "needs-you") - Number(left.attention === "needs-you"),
    );
  const providersByKey = new Map<string, FleetProvider>();
  for (const thread of own) {
    if (thread.provider === null || (thread.attention === null && !thread.sessionLive)) continue;
    const key = thread.provider.instanceId ?? thread.provider.driverKind;
    const current = providersByKey.get(key) ?? {
      key,
      environmentId: input.environmentId,
      instanceId: thread.provider.instanceId,
      driverKind: thread.provider.driverKind,
      working: 0,
      needsYou: 0,
      work: "idle" as const,
    };
    const working = current.working + (thread.attention === "working" ? 1 : 0);
    const needsYou = current.needsYou + (thread.attention === "needs-you" ? 1 : 0);
    providersByKey.set(key, { ...current, working, needsYou, work: workOf({ working, needsYou }) });
  }
  const working = live.filter((thread) => thread.attention === "working").length;
  const needsYou = live.length - working;
  return {
    ...input,
    working,
    needsYou,
    work: workOf({ working, needsYou }),
    providers: [...providersByKey.values()].toSorted((left, right) =>
      left.key.localeCompare(right.key),
    ),
    threads: live,
  };
}

/** Counts every computer's threads; the others are ordered by name, so the graph holds still. */
export function buildFleetModel(input: {
  readonly center: FleetComputerInput;
  readonly others: readonly FleetComputerInput[];
  readonly threads: readonly FleetThreadInput[];
}): FleetModel {
  const center = buildComputer(input.center, input.threads);
  const others = input.others
    .map((computer) => buildComputer(computer, input.threads))
    .toSorted(compareLabels);
  const all = [center, ...others];
  return {
    center,
    others,
    working: all.reduce((sum, computer) => sum + computer.working, 0),
    needsYou: all.reduce((sum, computer) => sum + computer.needsYou, 0),
  };
}

function lastSeenPhrase(lastSeenAt: string, nowMs: number): string {
  const elapsed = formatElapsedDurationLabel(lastSeenAt, nowMs);
  return elapsed === "just now" ? "just now" : `${elapsed} ago`;
}

/**
 * A computer's work (or the whole fleet's) in a few words: "2 working · 1
 * needs you", or "" when quiet.
 */
export function describeComputerCounts(
  computer: Pick<FleetComputer, "working" | "needsYou">,
): string {
  return [
    computer.working > 0 ? `${computer.working} working` : null,
    computer.needsYou > 0
      ? `${computer.needsYou} ${computer.needsYou === 1 ? "needs" : "need"} you`
      : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");
}

/**
 * The mono line under a computer's name: where it is, or how long it has been
 * gone, and for a while after it froze or slept, "Froze 3 min ago".
 */
export function describeComputerLocation(computer: FleetComputerInput, nowMs: number): string {
  const location = describeComputerPlace(computer, nowMs);
  const stall = computer.recentStall;
  if (computer.connection !== "connected" || !stall || !isComputerStallRecent(stall, nowMs)) {
    return location;
  }
  const note = describeComputerStallNote(stall, nowMs);
  return location ? `${location} · ${note}` : note;
}

function describeComputerPlace(computer: FleetComputerInput, nowMs: number): string {
  if (computer.kind === "this") {
    // The phone app's center is the device in hand, whose name says so already.
    if (computer.environmentId === null) return "";
    return computer.connection === "connected"
      ? "This computer"
      : computer.connection === "reconnecting"
        ? "This computer · Reconnecting"
        : "This computer · Offline";
  }
  if (computer.kind === "linked") {
    // This app doesn't connect to it: what is known is its link and last contact.
    const base = computer.linkedWith ? `Linked with ${computer.linkedWith}` : "Linked";
    if (computer.connection === "reconnecting") return `${base} · Reconnecting`;
    if (computer.connection === "offline" && computer.lastSeenAt !== null) {
      return `${base} · ${lastSeenPhrase(computer.lastSeenAt, nowMs)}`;
    }
    return base;
  }
  switch (computer.connection) {
    case "reconnecting":
      return "Reconnecting";
    case "offline":
      return computer.lastSeenAt === null
        ? "Offline"
        : `Offline · ${lastSeenPhrase(computer.lastSeenAt, nowMs)}`;
    case "needs-code":
      return "Needs a new code";
    case "disconnected":
      return "Disconnected";
    case "connected":
      switch (computer.route) {
        case "network":
          return "On your network";
        case "relay":
          return "Through the relay";
        case "ssh":
          return "Over SSH";
        case null:
          return "Connected";
      }
  }
}

function joinNames(names: readonly string[]): string {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/** "3 working and 1 needs you, on 2 computers. Mac mini is offline." */
export function describeFleetSummary(model: FleetModel): string {
  const busy = [model.center, ...model.others].filter((computer) => computer.work !== "idle");
  const parts = [
    model.working > 0 ? `${model.working} working` : null,
    model.needsYou > 0 ? `${model.needsYou} ${model.needsYou === 1 ? "needs" : "need"} you` : null,
  ].filter((part): part is string => part !== null);
  const work =
    parts.length === 0
      ? "Nothing is running right now."
      : `${parts.join(" and ")}, on ${busy.length === 1 ? "1 computer" : `${busy.length} computers`}.`;
  const offline = model.others
    .filter(
      (computer) =>
        computer.kind === "computer" && computer.connection === "offline" && !computer.problem,
    )
    .map((computer) => computer.label);
  const needsCode = model.others
    .filter((computer) => computer.kind === "computer" && computer.connection === "needs-code")
    .map((computer) => computer.label);
  return [
    work,
    offline.length > 0
      ? `${joinNames(offline)} ${offline.length === 1 ? "is" : "are"} offline.`
      : null,
    needsCode.length > 0
      ? `${joinNames(needsCode)} ${needsCode.length === 1 ? "needs" : "need"} a new code.`
      : null,
  ]
    .filter((sentence) => sentence !== null)
    .join(" ");
}

/**
 * The muted line under the threads: the computers and devices with nothing
 * running, said once ("iPhone is reconnecting. Mac mini was last seen 2h
 * ago."), or null when every one of them is busy.
 */
export function describeQuietComputers(
  computers: readonly FleetComputer[],
  nowMs: number,
): string | null {
  // A linked computer this app doesn't connect to isn't quiet: its work is out of sight.
  const quiet = computers.filter(
    (computer) => computer.threads.length === 0 && computer.kind !== "linked",
  );
  const idle = quiet
    .filter((computer) => computer.connection === "connected")
    .map((computer) => computer.label);
  const reconnecting = quiet
    .filter((computer) => computer.connection === "reconnecting")
    .map((computer) => computer.label);
  const sentences = [
    idle.length > 0 ? `${joinNames(idle)} ${idle.length === 1 ? "is" : "are"} idle.` : null,
    reconnecting.length > 0
      ? `${joinNames(reconnecting)} ${reconnecting.length === 1 ? "is" : "are"} reconnecting.`
      : null,
    ...quiet
      .filter((computer) => computer.connection === "offline")
      .map((computer) =>
        computer.lastSeenAt === null
          ? `${computer.label} is offline.`
          : `${computer.label} was last seen ${lastSeenPhrase(computer.lastSeenAt, nowMs)}.`,
      ),
  ].filter((sentence): sentence is string => sentence !== null);
  return sentences.length > 0 ? sentences.join(" ") : null;
}

/** How a line in the graph is drawn. */
export type FleetLineState = "working" | "needs-you" | "connected" | "reconnecting" | "offline";

/**
 * A line carries motion while anything at its end runs, even when something
 * else there waits on the user: the node's ring and badge say that part.
 */
export function lineWork(counts: {
  readonly working: number;
  readonly needsYou: number;
}): FleetLineState {
  return counts.working > 0 ? "working" : counts.needsYou > 0 ? "needs-you" : "connected";
}

/**
 * The line from this computer to another: this app's connection to it. Its
 * connection state speaks first; while connected it carries the computer's
 * work.
 */
export function resolveConnectionLineState(computer: FleetComputer): FleetLineState {
  if (computer.connection === "needs-code" || computer.connection === "disconnected") {
    return "offline";
  }
  if (computer.connection !== "connected") return computer.connection;
  return lineWork(computer);
}

/** The line from a computer to one of its agents. */
export function resolveProviderLineState(
  computer: FleetComputer,
  provider: FleetProvider,
): FleetLineState {
  if (computer.connection !== "connected") return "offline";
  return lineWork(provider);
}
