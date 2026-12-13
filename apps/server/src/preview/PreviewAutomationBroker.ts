/**
 * Carries a tool call from a provider session to the browser tab the user has
 * open, and the answer back.
 *
 * The server cannot touch a page. The page lives in a webview owned by the
 * desktop main process, and the only thing that can reach it is the renderer
 * showing the browser panel. So a tool call becomes a request parked here,
 * handed down the client's subscription, and settled when the client answers.
 *
 * Everything difficult about that is the failure cases, which is most of what
 * this file is: nobody is showing the thread, the client disappeared halfway
 * through, the page never answered, the answer is bigger than the conversation
 * can hold. Each one is a different sentence to the agent, because each one has
 * a different next move.
 *
 * A deadline that passes is also told to the client, when it can hear it: the
 * agent has already been answered with a timeout, and the same action landing
 * later would be a second, unasked-for answer to the page.
 */
import {
  type AuthSessionId,
  PREVIEW_AUTOMATION_USER_WAIT_MS,
  PreviewAutomationDisconnectedError,
  PreviewAutomationNoHostError,
  PreviewAutomationResultTooLargeError,
  PreviewAutomationTimeoutError,
  PreviewAutomationUnsupportedError,
  type PreviewAutomationActivity,
  type PreviewAutomationBrowserHost,
  type PreviewAutomationError,
  type PreviewAutomationClaim,
  type PreviewAutomationClientHost,
  type PreviewAutomationHost,
  type PreviewAutomationHostFeature,
  type PreviewAutomationHostMessage,
  type PreviewAutomationOperation,
  type PreviewAutomationProgress,
  type PreviewAutomationRequest,
  type PreviewAutomationResponse,
  type ThreadId,
} from "@threadlines/contracts";
import { PreviewAutomationExecutionError } from "@threadlines/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { normalizePreviewWaitForTimeoutMs } from "@threadlines/shared/preview";

/**
 * Long enough for a page that is still fetching, short enough that a wedged
 * client does not hold a turn open indefinitely.
 */
export const PREVIEW_AUTOMATION_DEFAULT_TIMEOUT_MS = 20_000;
/**
 * A snapshot of a large page, or an evaluate that returned the DOM, can be
 * bigger than the conversation it is going into. Refused rather than truncated:
 * half a result read as a whole one is worse than an error that says to narrow
 * the request.
 */
export const PREVIEW_AUTOMATION_RESULT_LIMIT_BYTES = 512_000;
/**
 * A screenshot is a backstop rather than a budget. The desktop already keeps
 * the picture small (a few hundred kilobytes, usually far less), and it goes
 * back as an image block, which the model sees as a picture rather than reads
 * as text, so the text limit says nothing about it.
 */
export const PREVIEW_AUTOMATION_SCREENSHOT_LIMIT_BYTES = 1_500_000;

/**
 * How recently a computer must have been used to count as the one the user is
 * at. Long enough to cover reading a page without touching anything, short
 * enough that walking to the other machine moves the browser within minutes.
 */
export const PREVIEW_AUTOMATION_PRESENT_MS = 2 * 60_000;

/**
 * How idle a computer may be before a claim from it is treated as a background
 * restore or reconnect rather than the user actively clicking there. System
 * idle time is reported in whole seconds, so an active click reads as 0ms while
 * an untouched computer that passively reconnects reads >= 1000ms.
 */
export const PREVIEW_AUTOMATION_STALE_CLAIM_IDLE_MS = 1_000;

/** The most a call's result may weigh before the agent is refused it. */
export function previewAutomationResultLimitBytes(operation: PreviewAutomationOperation): number {
  return operation === "screenshot" || operation === "recordingRead"
    ? PREVIEW_AUTOMATION_SCREENSHOT_LIMIT_BYTES
    : PREVIEW_AUTOMATION_RESULT_LIMIT_BYTES;
}

/**
 * How long a call may take before the agent is told it timed out.
 *
 * A wait is the one operation whose length the agent chooses, so its deadline
 * is the wait itself on top of the usual allowance -- otherwise a thirty second
 * wait would be abandoned at twenty and keep the tab busy for ten more.
 */
export function previewAutomationDeadlineMs(
  operation: PreviewAutomationOperation,
  input: unknown,
): number {
  if (operation !== "waitFor") {
    return PREVIEW_AUTOMATION_DEFAULT_TIMEOUT_MS;
  }
  const requested = (input as { timeoutMs?: unknown } | null | undefined)?.timeoutMs;
  return (
    PREVIEW_AUTOMATION_DEFAULT_TIMEOUT_MS +
    normalizePreviewWaitForTimeoutMs(typeof requested === "number" ? requested : undefined)
  );
}

/**
 * Extended arguments added to existing operations (`snapshot`, `screenshot`,
 * `resize`) require the connected desktop host to advertise `extendedAutomation`
 * so an older host never silently ignores scoping/cropping/mobile flags.
 */
function requiresExtendedAutomation(
  operation: PreviewAutomationOperation,
  input: unknown,
): boolean {
  if (typeof input !== "object" || input === null) return false;
  const record = input as Record<string, unknown>;
  if (operation === "snapshot") {
    return (
      record.selector !== undefined || record.ref !== undefined || record.maxChars !== undefined
    );
  }
  if (operation === "screenshot") {
    return record.fullPage === true || record.target !== undefined;
  }
  if (operation === "resize") {
    return record.mobile !== undefined;
  }
  return false;
}

export interface PreviewAutomationHostDevice {
  readonly name?: string | undefined;
  readonly os?: string | undefined;
}

export interface PreviewAutomationClientHostOptions {
  /** A reconnect may keep the host id, but must retain the authenticated session. */
  readonly sessionId?: AuthSessionId | undefined;
  /** Connection identity shared with chat commands sent over the same socket. */
  readonly connectionKey?: string | undefined;
  /** Reads the human-readable name and OS of this connected desktop host. */
  readonly readDevice?: Effect.Effect<PreviewAutomationHostDevice> | undefined;
}

export interface PreviewAutomationInvokeInput {
  readonly threadId: ThreadId;
  readonly agentId: string;
  readonly agentLabel?: string | undefined;
  readonly operation: PreviewAutomationOperation;
  readonly input: unknown;
  readonly timeoutMs?: number | undefined;
  /** Optional host protocol feature that must be advertised by the target desktop host. */
  readonly requiredFeature?: PreviewAutomationHostFeature | undefined;
  /**
   * Notified with which computer's browser panel handled the call when it ran
   * on another computer or while multiple desktop clients were connected.
   */
  readonly onHost?: ((host: PreviewAutomationBrowserHost) => void) | undefined;
}

export class PreviewAutomationBroker extends Context.Service<
  PreviewAutomationBroker,
  {
    /**
     * Registers a client as the browser for a thread and hands back the
     * requests meant for it. Scoped: leaving the scope unregisters, which is
     * what makes closing the panel or dropping the socket the same event.
     */
    readonly connect: (
      host: PreviewAutomationHost,
    ) => Effect.Effect<Stream.Stream<PreviewAutomationHostMessage>, never, Scope.Scope>;
    /**
     * Registers a client as the browser for every thread routed to it, for as
     * long as the scope lasts. Requests carry their thread.
     */
    readonly connectClient: (
      host: PreviewAutomationClientHost,
      options?: PreviewAutomationClientHostOptions,
    ) => Effect.Effect<Stream.Stream<PreviewAutomationHostMessage>, never, Scope.Scope>;
    /**
     * Capture the sending desktop now. Run the returned effect only when its
     * message commits, possibly after a reconnect under the same session.
     */
    readonly noteUserMessage: (threadId: ThreadId, connectionKey: string) => Effect.Effect<void>;
    /**
     * The user opened a thread's browser on this client, so its requests come
     * here from now on. The client that had it is told to let it go, and any
     * request still in flight there fails rather than landing on pages the
     * user is no longer looking at.
     */
    readonly claim: (claim: PreviewAutomationClaim) => Effect.Effect<void>;
    /** How recently a client's computer was used: where the user is. */
    readonly active: (activity: PreviewAutomationActivity) => Effect.Effect<void>;
    readonly respond: (response: PreviewAutomationResponse) => Effect.Effect<void>;
    /**
     * A request is now waiting on the user. Its deadline moves to
     * {@link PREVIEW_AUTOMATION_USER_WAIT_MS} from now -- once: a client that
     * keeps saying so cannot hold a turn open indefinitely.
     */
    readonly progress: (progress: PreviewAutomationProgress) => Effect.Effect<void>;
    readonly invoke: (
      input: PreviewAutomationInvokeInput,
    ) => Effect.Effect<unknown, PreviewAutomationError>;
    /** Whether a thread has a browser standing by, for callers that would
     *  rather not offer a tool that cannot work. */
    readonly hasHost: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Whether a thread's browser host supports safe remote viewer control (per-agent dialog isolation). */
    readonly hasRemoteHost: (threadId: ThreadId) => Effect.Effect<boolean>;
  }
>()("@threadlines/server/preview/PreviewAutomationBroker") {}

/** The broker itself, for callers that hold one rather than resolve it. */
export type PreviewAutomationBrokerService = PreviewAutomationBroker["Service"];

interface HostConnection {
  readonly hostId: string;
  readonly operations: ReadonlySet<PreviewAutomationOperation>;
  readonly features: ReadonlySet<PreviewAutomationHostFeature>;
  readonly queue: Queue.Queue<PreviewAutomationHostMessage>;
}

interface ClientHostConnection extends HostConnection {
  readonly machineLocal: boolean;
  readonly sessionId?: AuthSessionId | undefined;
  readonly connectionKey?: string | undefined;
  readonly readDevice?: Effect.Effect<PreviewAutomationHostDevice> | undefined;
  /** Connection order, newest highest: the tie-break between clients. */
  readonly sequence: number;
}

function isClientHostConnection(connection: HostConnection): connection is ClientHostConnection {
  return "machineLocal" in connection;
}

/**
 * Who served a thread's browser last, and which agents used it there. Kept
 * past that client leaving: the agents' idea of the page is still from there.
 */
interface ThreadHolder {
  readonly hostId: string;
  readonly agentIds: Set<string>;
}

interface PendingRequest {
  readonly threadId: ThreadId;
  readonly operation: PreviewAutomationOperation;
  readonly hostId: string;
  /**
   * The connection it was handed to. A client reconnecting keeps its host id,
   * and the old connection's late goodbye must not fail the new one's calls.
   */
  readonly connection: HostConnection;
  readonly deferred: Deferred.Deferred<unknown, PreviewAutomationError>;
  /** When the agent is told it timed out. Moved once, by `progress`. */
  deadlineAt: number;
  awaitingUser: boolean;
}

export const make = Effect.gen(function* PreviewAutomationBrokerMake() {
  // Plain maps rather than a SynchronizedRef: every mutation below happens in
  // one synchronous run with no yield inside it, so there is no interleaving to
  // protect against, and a ref would only add ceremony.
  const hosts = new Map<ThreadId, HostConnection>();
  const clientHosts = new Map<string, ClientHostConnection>();
  const clientHostsByConnectionKey = new Map<string, ClientHostConnection>();
  /**
   * Which client holds each thread's browser, by host id. Kept when that
   * client drops: it keeps its id when it comes back, and its pages are still
   * there. A thread whose holder is not connected finds another when called.
   */
  const threadOwners = new Map<ThreadId, string>();
  /**
   * Previous hosts for a thread waiting for their last in-flight request to
   * finish before receiving `{ _tag: "release" }`. Used when the user sends a
   * message from another desktop while an older call is still running, so new
   * calls route to the user's new computer immediately without aborting the
   * call already in progress.
   */
  const pendingReleases = new Map<ThreadId, Set<ClientHostConnection>>();
  const pending = new Map<string, PendingRequest>();
  /**
   * Claims from a client whose host has not registered yet: the panel's claim
   * and the host's subscription travel separately, and either can land first.
   * Bounded, since a host id that never registers would otherwise stay forever.
   */
  const earlyClaims = new Map<string, Set<ThreadId>>();
  const MAX_EARLY_CLAIM_HOSTS = 64;
  /**
   * When each client's computer was last used, by host id rather than on the
   * connection: a reconnecting client keeps its answer, and activity can
   * arrive before the host registers. Bounded like the early claims.
   */
  const lastInputByHost = new Map<string, number>();
  const MAX_INPUT_HOSTS = 64;
  const holders = new Map<ThreadId, ThreadHolder>();
  /** Agents told nothing yet about their thread's browser having moved. */
  const movedAgents = new Map<ThreadId, Set<string>>();
  const MAX_TRACKED_THREADS = 512;
  let requestSequence = 0;
  let clientSequence = 0;

  const noteInput = (hostId: string, at: number) => {
    const previous = lastInputByHost.get(hostId);
    lastInputByHost.delete(hostId);
    if (lastInputByHost.size >= MAX_INPUT_HOSTS) {
      const oldest = lastInputByHost.keys().next().value;
      if (oldest !== undefined) lastInputByHost.delete(oldest);
    }
    lastInputByHost.set(hostId, previous === undefined ? at : Math.max(previous, at));
  };

  const isPresent = (hostId: string, now: number) => {
    const at = lastInputByHost.get(hostId);
    return at !== undefined && now - at < PREVIEW_AUTOMATION_PRESENT_MS;
  };

  /**
   * Whether a client's pages reach the agent's `localhost`: it is on the
   * server's machine, or it carries loopback traffic back here.
   */
  const reachesLoopback = (connection: ClientHostConnection) =>
    connection.machineLocal || connection.features.has("loopbackTunnel");

  /**
   * Records who serves a thread now. A different computer from the last one
   * means every agent that used the browser there is working from pages that
   * are not here, and is told so on its next call.
   */
  const recordHolder = (threadId: ThreadId, hostId: string) => {
    const previous = holders.get(threadId);
    if (previous?.hostId === hostId) return;
    if (previous !== undefined && previous.agentIds.size > 0) {
      const moved = movedAgents.get(threadId) ?? new Set<string>();
      for (const agent of previous.agentIds) moved.add(agent);
      movedAgents.set(threadId, moved);
    }
    holders.delete(threadId);
    if (holders.size >= MAX_TRACKED_THREADS) {
      const oldest = holders.keys().next().value;
      if (oldest !== undefined) {
        holders.delete(oldest);
        movedAgents.delete(oldest);
      }
    }
    holders.set(threadId, { hostId, agentIds: new Set() });
  };

  /**
   * Settles everything still waiting on a host that has gone: for one thread,
   * or for every thread when a client-wide host leaves.
   */
  const failPendingForHost = (threadId: ThreadId | null, connection: HostConnection) => {
    const orphaned: PendingRequest[] = [];
    for (const [requestId, entry] of pending) {
      if ((threadId === null || entry.threadId === threadId) && entry.connection === connection) {
        pending.delete(requestId);
        orphaned.push(entry);
      }
    }
    return Effect.forEach(
      orphaned,
      (entry) =>
        Deferred.fail(
          entry.deferred,
          new PreviewAutomationDisconnectedError({ operation: entry.operation }),
        ),
      { discard: true },
    );
  };

  const disconnect = (threadId: ThreadId, connection: HostConnection) =>
    Effect.suspend(() => {
      // Only if it is still the registered one: a reconnect may already have
      // replaced it, and tearing down the newcomer on the old scope's way out
      // would leave the thread with no browser at all.
      if (hosts.get(threadId) === connection) {
        hosts.delete(threadId);
      }
      return failPendingForHost(threadId, connection).pipe(
        Effect.andThen(Queue.shutdown(connection.queue)),
        Effect.asVoid,
      );
    });

  const connect = Effect.fn("PreviewAutomationBroker.connect")(function* (
    host: PreviewAutomationHost,
  ) {
    const queue = yield* Queue.unbounded<PreviewAutomationHostMessage>();
    const connection: HostConnection = {
      hostId: host.hostId,
      operations: new Set(host.operations),
      features: new Set(host.features ?? []),
      queue,
    };

    // One browser per thread. A second connection is a reload or a second
    // window, and the newest one is the one the user is looking at.
    const displaced = hosts.get(host.threadId);
    if (displaced !== undefined) {
      yield* disconnect(host.threadId, displaced);
    }
    hosts.set(host.threadId, connection);

    yield* Effect.addFinalizer(() => disconnect(host.threadId, connection));
    return Stream.fromQueue(queue);
  });

  const disconnectClient = (connection: ClientHostConnection) =>
    Effect.suspend(() => {
      if (clientHosts.get(connection.hostId) === connection) {
        clientHosts.delete(connection.hostId);
      }
      if (
        connection.connectionKey !== undefined &&
        clientHostsByConnectionKey.get(connection.connectionKey) === connection
      ) {
        clientHostsByConnectionKey.delete(connection.connectionKey);
      }
      for (const [threadId, awaiting] of pendingReleases) {
        awaiting.delete(connection);
        if (awaiting.size === 0) pendingReleases.delete(threadId);
      }
      return failPendingForHost(null, connection).pipe(
        Effect.andThen(Queue.shutdown(connection.queue)),
        Effect.asVoid,
      );
    });

  const connectClient = Effect.fn("PreviewAutomationBroker.connectClient")(function* (
    host: PreviewAutomationClientHost,
    options?: PreviewAutomationClientHostOptions,
  ) {
    const queue = yield* Queue.unbounded<PreviewAutomationHostMessage>();
    clientSequence += 1;
    const connection: ClientHostConnection = {
      hostId: host.hostId,
      operations: new Set(host.operations),
      features: new Set(host.features),
      machineLocal: host.machineLocal,
      sessionId: options?.sessionId,
      ...(options?.connectionKey === undefined ? {} : { connectionKey: options.connectionKey }),
      ...(options?.readDevice === undefined ? {} : { readDevice: options.readDevice }),
      sequence: clientSequence,
      queue,
    };
    // The same id again is the same client reconnecting.
    const displaced = clientHosts.get(host.hostId);
    if (displaced !== undefined) {
      yield* disconnectClient(displaced);
    }
    clientHosts.set(host.hostId, connection);
    if (connection.connectionKey !== undefined) {
      clientHostsByConnectionKey.set(connection.connectionKey, connection);
    }
    yield* Effect.addFinalizer(() => disconnectClient(connection));
    const claimed = earlyClaims.get(host.hostId);
    earlyClaims.delete(host.hostId);
    for (const threadId of claimed ?? []) {
      yield* claim({ hostId: host.hostId, threadId });
    }
    return Stream.fromQueue(queue);
  });

  const setOwner = (threadId: ThreadId, hostId: string) => {
    threadOwners.delete(threadId);
    if (threadOwners.size >= MAX_TRACKED_THREADS) {
      const oldest = threadOwners.keys().next().value;
      if (oldest !== undefined) threadOwners.delete(oldest);
    }
    threadOwners.set(threadId, hostId);
  };

  const addPendingRelease = (threadId: ThreadId, connection: ClientHostConnection) => {
    let set = pendingReleases.get(threadId);
    if (set === undefined) {
      if (pendingReleases.size >= MAX_TRACKED_THREADS) {
        const oldest = pendingReleases.keys().next().value;
        if (oldest !== undefined) pendingReleases.delete(oldest);
      }
      set = new Set();
      pendingReleases.set(threadId, set);
    }
    set.add(connection);
  };

  const removePendingReleaseHost = (threadId: ThreadId, hostId: string) => {
    const set = pendingReleases.get(threadId);
    if (set === undefined) return;
    for (const connection of set) {
      if (connection.hostId === hostId) {
        set.delete(connection);
      }
    }
    if (set.size === 0) pendingReleases.delete(threadId);
  };

  const hasPendingForConnection = (threadId: ThreadId, connection: HostConnection) => {
    for (const entry of pending.values()) {
      if (entry.threadId === threadId && entry.connection === connection) return true;
    }
    return false;
  };

  const flushPendingRelease = (threadId: ThreadId, connection: HostConnection) =>
    Effect.suspend(() => {
      if (!isClientHostConnection(connection)) return Effect.void;
      const set = pendingReleases.get(threadId);
      if (set === undefined || !set.has(connection)) return Effect.void;
      if (hasPendingForConnection(threadId, connection)) return Effect.void;
      set.delete(connection);
      if (set.size === 0) pendingReleases.delete(threadId);
      if (threadOwners.get(threadId) === connection.hostId) return Effect.void;
      return Queue.offer(connection.queue, { _tag: "release", threadId }).pipe(Effect.asVoid);
    });

  /**
   * Gives a thread's browser to another client, and tells the one that had it.
   * When `abortInFlight` is false (a chat message handoff), any previous host
   * with an active request finishes that request first and receives `release`
   * as soon as it settles, while every new call already routes to `hostId`.
   */
  const transfer = Effect.fn("PreviewAutomationBroker.transfer")(function* (
    threadId: ThreadId,
    hostId: string,
    options?: { readonly abortInFlight?: boolean },
  ) {
    const abortInFlight = options?.abortInFlight ?? true;
    const previous = threadOwners.get(threadId);
    setOwner(threadId, hostId);
    recordHolder(threadId, hostId);
    removePendingReleaseHost(threadId, hostId);

    const toRelease = new Set<ClientHostConnection>();
    if (abortInFlight) {
      const deferred = pendingReleases.get(threadId);
      if (deferred !== undefined) {
        for (const connection of deferred) {
          if (connection.hostId !== hostId) toRelease.add(connection);
        }
        pendingReleases.delete(threadId);
      }
    }
    const released = previous === undefined ? undefined : clientHosts.get(previous);
    if (released !== undefined && released.hostId !== hostId) {
      if (!abortInFlight && hasPendingForConnection(threadId, released)) {
        addPendingRelease(threadId, released);
      } else {
        toRelease.add(released);
      }
    }
    for (const connection of toRelease) {
      yield* failPendingForHost(threadId, connection);
      yield* Queue.offer(connection.queue, { _tag: "release", threadId });
    }
  });

  const isStaleClaimAgainst = (claimerHostId: string, activeHostId: string, now: number) => {
    if (!clientHosts.has(activeHostId) || !isPresent(activeHostId, now)) {
      return false;
    }
    if (!isPresent(claimerHostId, now)) {
      return true;
    }
    const claimerAt = lastInputByHost.get(claimerHostId);
    const activeAt = lastInputByHost.get(activeHostId);
    return (
      claimerAt !== undefined &&
      activeAt !== undefined &&
      now - claimerAt >= PREVIEW_AUTOMATION_STALE_CLAIM_IDLE_MS &&
      claimerAt < activeAt
    );
  };

  const claim = Effect.fn("PreviewAutomationBroker.claim")(function* (
    request: PreviewAutomationClaim,
  ) {
    const now = yield* Clock.currentTimeMillis;
    if (request.idleMs !== undefined) {
      noteInput(request.hostId, now - request.idleMs);
    }
    if (!clientHosts.has(request.hostId)) {
      if (!earlyClaims.has(request.hostId) && earlyClaims.size >= MAX_EARLY_CLAIM_HOSTS) {
        const oldest = earlyClaims.keys().next().value;
        if (oldest !== undefined) earlyClaims.delete(oldest);
      }
      earlyClaims.set(
        request.hostId,
        (earlyClaims.get(request.hostId) ?? new Set<ThreadId>()).add(request.threadId),
      );
      return;
    }
    // A panel put back on screen by a launch or a reconnect claims too. From
    // a computer nobody is using -- or one that has been idle longer than the
    // computer currently in use -- it does not take the browser away.
    const ownerId = threadOwners.get(request.threadId);
    if (
      ownerId !== undefined &&
      ownerId !== request.hostId &&
      isStaleClaimAgainst(request.hostId, ownerId, now)
    ) {
      return;
    }
    yield* transfer(request.threadId, request.hostId);
  });

  const active = Effect.fn("PreviewAutomationBroker.active")(function* (
    activity: PreviewAutomationActivity,
  ) {
    noteInput(activity.hostId, (yield* Clock.currentTimeMillis) - activity.idleMs);
  });

  /** Whether a call is still running on a client for a thread. */
  const hasPendingOn = (threadId: ThreadId, hostId: string) => {
    for (const entry of pending.values()) {
      if (entry.threadId === threadId && entry.hostId === hostId) return true;
    }
    return false;
  };

  const noteUserMessage = (threadId: ThreadId, connectionKey: string) => {
    const sender = clientHostsByConnectionKey.get(connectionKey);
    if (!sender) return Effect.void;
    const { hostId, sequence, sessionId } = sender;
    const eligible = reachesLoopback(sender);
    return Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = clientHosts.get(hostId);
      if (
        !current ||
        (current.sequence !== sequence &&
          (sessionId === undefined || current.sessionId !== sessionId))
      )
        return;
      noteInput(hostId, now);
      if (!eligible || !reachesLoopback(current) || threadOwners.get(threadId) === hostId) return;
      yield* transfer(threadId, hostId, { abortInFlight: false });
    });
  };

  /**
   * The client among those reaching the agent's `localhost` whose computer
   * was used last, or none when no such client has said.
   */
  const lastUsedClient = (): ClientHostConnection | undefined => {
    let chosen: ClientHostConnection | undefined;
    let chosenAt = Number.NEGATIVE_INFINITY;
    for (const candidate of clientHosts.values()) {
      const at = lastInputByHost.get(candidate.hostId);
      if (at === undefined || !reachesLoopback(candidate)) continue;
      if (at > chosenAt || (at === chosenAt && candidate.sequence > (chosen?.sequence ?? 0))) {
        chosen = candidate;
        chosenAt = at;
      }
    }
    return chosen;
  };

  /**
   * The host for one call: a client showing the thread the old way, else the
   * client that holds the thread's browser, else a new holder.
   *
   * A new holder is the computer the user used last, among clients whose
   * pages reach the agent's `localhost`; with nobody having said, the server's
   * own machine, then the newest client. A holder keeps the browser -- its
   * tabs and sign-ins are there -- until the user is plainly elsewhere: its
   * computer has gone unused for a while and another one is in use. Even then
   * not while a call is running on it, which would be cut off halfway.
   */
  const resolveHost = Effect.fn("PreviewAutomationBroker.resolveHost")(function* (
    threadId: ThreadId,
  ) {
    const legacy = hosts.get(threadId);
    if (legacy !== undefined) {
      return legacy;
    }
    const now = yield* Clock.currentTimeMillis;
    const ownerId = threadOwners.get(threadId);
    const owner = ownerId === undefined ? undefined : clientHosts.get(ownerId);
    if (owner !== undefined) {
      const used = lastUsedClient();
      const ownerAt = lastInputByHost.get(owner.hostId);
      const moveTo =
        used !== undefined &&
        used !== owner &&
        isPresent(used.hostId, now) &&
        !isPresent(owner.hostId, now) &&
        (ownerAt === undefined || (lastInputByHost.get(used.hostId) ?? 0) > ownerAt) &&
        !hasPendingOn(threadId, owner.hostId)
          ? used
          : undefined;
      if (moveTo === undefined) {
        return owner;
      }
      yield* transfer(threadId, moveTo.hostId);
      return moveTo;
    }
    let chosen = lastUsedClient();
    if (chosen === undefined) {
      for (const candidate of clientHosts.values()) {
        if (
          chosen === undefined ||
          (candidate.machineLocal && !chosen.machineLocal) ||
          (candidate.machineLocal === chosen.machineLocal && candidate.sequence > chosen.sequence)
        ) {
          chosen = candidate;
        }
      }
    }
    if (chosen !== undefined) {
      setOwner(threadId, chosen.hostId);
      recordHolder(threadId, chosen.hostId);
    }
    return chosen;
  });

  const respond = Effect.fn("PreviewAutomationBroker.respond")(function* (
    response: PreviewAutomationResponse,
  ) {
    const entry = pending.get(response.requestId);
    // A response with nothing waiting is a request that already timed out or
    // whose host was replaced. Dropping it is right; the caller has moved on.
    if (entry === undefined) {
      return;
    }
    pending.delete(response.requestId);
    if (response.error !== undefined) {
      yield* Deferred.fail(
        entry.deferred,
        new PreviewAutomationExecutionError({
          operation: entry.operation,
          detail: response.error,
        }),
      );
      yield* flushPendingRelease(entry.threadId, entry.connection);
      return;
    }
    yield* Deferred.succeed(entry.deferred, response.result ?? null);
    yield* flushPendingRelease(entry.threadId, entry.connection);
  });

  const invoke = Effect.fn("PreviewAutomationBroker.invoke")(function* (
    input: PreviewAutomationInvokeInput,
  ) {
    const connection = yield* resolveHost(input.threadId);
    if (connection === undefined) {
      return yield* Effect.fail(
        new PreviewAutomationNoHostError({
          threadId: input.threadId,
          operation: input.operation,
        }),
      );
    }
    // Asked before sending rather than discovered by silence: a client that
    // cannot do this should say so as an answer, not as a twenty second wait.
    if (!connection.operations.has(input.operation)) {
      return yield* Effect.fail(
        new PreviewAutomationUnsupportedError({ operation: input.operation }),
      );
    }
    if (
      requiresExtendedAutomation(input.operation, input.input) &&
      !connection.features.has("extendedAutomation")
    ) {
      return yield* Effect.fail(
        new PreviewAutomationUnsupportedError({ operation: input.operation }),
      );
    }
    if (input.requiredFeature !== undefined && !connection.features.has(input.requiredFeature)) {
      return yield* Effect.fail(
        new PreviewAutomationUnsupportedError({ operation: input.operation }),
      );
    }
    const clientConnection = isClientHostConnection(connection) ? connection : undefined;
    const reportHost =
      input.onHost !== undefined &&
      clientConnection !== undefined &&
      (!clientConnection.machineLocal || clientHosts.size > 1);
    const notifyHost = () =>
      reportHost && clientConnection !== undefined && input.onHost !== undefined
        ? (clientConnection.readDevice === undefined
            ? Effect.succeed<PreviewAutomationHostDevice>({})
            : clientConnection.readDevice.pipe(
                Effect.orElseSucceed((): PreviewAutomationHostDevice => ({})),
              )
          ).pipe(
            Effect.map((device) => {
              input.onHost?.({
                local: clientConnection.machineLocal,
                ...(device.name === undefined ? {} : { name: device.name }),
                ...(device.os === undefined ? {} : { os: device.os }),
              });
            }),
          )
        : Effect.void;
    if (input.operation === "upload" && clientConnection?.machineLocal !== true) {
      yield* notifyHost();
      return yield* Effect.fail(
        new PreviewAutomationExecutionError({
          operation: "upload",
          detail:
            "File upload is only available when the Threadlines desktop browser runs on the same computer as this workspace.",
        }),
      );
    }

    // A per-thread host predates moving between computers; only client-wide
    // hosts are held to account for which agents saw which pages.
    let moved = false;
    if (hosts.get(input.threadId) !== connection) {
      holders.get(input.threadId)?.agentIds.add(input.agentId);
      moved = movedAgents.get(input.threadId)?.delete(input.agentId) ?? false;
    }

    requestSequence += 1;
    const requestId = `${input.threadId}:${requestSequence}`;
    const deferred = yield* Deferred.make<unknown, PreviewAutomationError>();
    const startedAt = yield* Clock.currentTimeMillis;
    const timeoutMs = input.timeoutMs ?? previewAutomationDeadlineMs(input.operation, input.input);
    const entry: PendingRequest = {
      threadId: input.threadId,
      operation: input.operation,
      hostId: connection.hostId,
      connection,
      deferred,
      deadlineAt: startedAt + timeoutMs,
      awaitingUser: false,
    };
    pending.set(requestId, entry);

    // Sleeps until the deadline, and again if `progress` moved it meanwhile.
    const deadlinePassed = Effect.gen(function* () {
      while (true) {
        const remaining = entry.deadlineAt - (yield* Clock.currentTimeMillis);
        if (remaining <= 0) return;
        yield* Effect.sleep(Duration.millis(remaining));
      }
    });
    const timedOut = deadlinePassed.pipe(
      // Told to the client before the agent hears it timed out, so the
      // request is already being dropped by the time the agent retries. A
      // client that cannot read a cancel is never sent one; a host that has
      // gone has a shut-down queue, and offering to it does nothing.
      Effect.andThen(
        connection.features.has("cancel")
          ? Queue.offer(connection.queue, { _tag: "cancel", requestId })
          : Effect.void,
      ),
      // Built when the time runs out, not now: by then the deadline may have
      // moved, and the agent should hear which kind of wait it was.
      Effect.andThen(
        Effect.suspend(() =>
          Effect.fail(
            new PreviewAutomationTimeoutError({
              operation: input.operation,
              timeoutMs: entry.deadlineAt - startedAt,
              ...(entry.awaitingUser ? { awaitedUser: true } : {}),
            }),
          ),
        ),
      ),
    );
    let responded = false;
    const restoreMovedIfUndelivered = () => {
      if (
        moved &&
        !responded &&
        hosts.get(input.threadId) !== connection &&
        holders.get(input.threadId)?.hostId === connection.hostId
      ) {
        const set = movedAgents.get(input.threadId) ?? new Set<string>();
        set.add(input.agentId);
        movedAgents.set(input.threadId, set);
      }
    };
    const sendCancelIfStillPending = () =>
      pending.has(requestId) && connection.features.has("cancel")
        ? Queue.offer(connection.queue, { _tag: "cancel", requestId }).pipe(Effect.asVoid)
        : Effect.void;
    const result = yield* Queue.offer(connection.queue, {
      requestId,
      threadId: input.threadId,
      agentId: input.agentId,
      ...(input.agentLabel !== undefined && connection.features.has("extendedAutomation")
        ? { agentLabel: input.agentLabel }
        : {}),
      operation: input.operation,
      input: input.input as PreviewAutomationRequest["input"],
      ...(moved ? { moved: true as const } : {}),
    }).pipe(
      Effect.andThen(
        Effect.raceFirst(
          Deferred.await(deferred).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                responded = true;
              }),
            ),
          ),
          timedOut,
        ),
      ),
      // If the caller is interrupted (for example, the user hit Stop), tell a
      // cancel-capable desktop host to drop the queued action or approval bar.
      Effect.onInterrupt(() =>
        Effect.suspend(() => {
          restoreMovedIfUndelivered();
          return sendCancelIfStillPending();
        }),
      ),
      Effect.onError(() =>
        Effect.sync(() => {
          restoreMovedIfUndelivered();
        }),
      ),
      Effect.tapError((error) =>
        error._tag === "PreviewAutomationExecutionError" ? notifyHost() : Effect.void,
      ),
      // Whatever settled it, this request is over. Left behind, its entry would
      // catch a late response meant for nobody and hold the deferred forever.
      Effect.ensuring(
        Effect.suspend(() => {
          pending.delete(requestId);
          return flushPendingRelease(input.threadId, connection);
        }),
      ),
    );

    const bytes = measure(result);
    const limitBytes = previewAutomationResultLimitBytes(input.operation);
    if (bytes > limitBytes) {
      return yield* Effect.fail(
        new PreviewAutomationResultTooLargeError({
          operation: input.operation,
          bytes,
          limitBytes,
        }),
      );
    }
    yield* notifyHost();
    return result;
  });

  const progress = Effect.fn("PreviewAutomationBroker.progress")(function* (
    update: PreviewAutomationProgress,
  ) {
    const entry = pending.get(update.requestId);
    if (entry === undefined || entry.awaitingUser) {
      return;
    }
    entry.awaitingUser = true;
    entry.deadlineAt = (yield* Clock.currentTimeMillis) + PREVIEW_AUTOMATION_USER_WAIT_MS;
  });

  const service: PreviewAutomationBrokerService = {
    connect,
    connectClient,
    claim,
    active,
    noteUserMessage,
    respond,
    progress,
    invoke,
    hasHost: (threadId: ThreadId) => Effect.sync(() => hosts.has(threadId) || clientHosts.size > 0),
    hasRemoteHost: (threadId: ThreadId) =>
      resolveHost(threadId).pipe(
        Effect.map((connection) => connection?.features.has("remotePreview") === true),
      ),
  };
  return service;
});

/** Byte length of the result as it will actually travel, not character count. */
function measure(result: unknown): number {
  if (result === null || result === undefined) {
    return 0;
  }
  try {
    return Buffer.byteLength(JSON.stringify(result) ?? "", "utf8");
  } catch {
    // Unserialisable is a different problem, and the caller will hit it next.
    return 0;
  }
}

export const layer = Layer.effect(PreviewAutomationBroker)(make);
