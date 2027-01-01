/**
 * Who a tool call is allowed to be.
 *
 * The tools take no thread argument, on purpose: an agent that names its own
 * thread is an agent that can name someone else's, and a model has no
 * business deciding whose page it drives or on whose behalf it asks another
 * agent. So the caller comes from the credential the request arrived with,
 * and the credential is minted here, by the code that already knows which
 * runtime it is starting.
 *
 * The endpoints are on loopback, but that is not the reason this exists.
 * Anything running on the machine can reach a loopback port, including the
 * very agents these tools are for -- and one of them wandering into another
 * thread's browser, or a read-only side runtime calling a tool that starts
 * work, is exactly the failure worth ruling out.
 *
 * Each credential also says what it may reach: the browser tools (`/mcp`)
 * and which room tools (`/mcp/room`). A side runtime's credential never
 * reaches the browser; the endpoint checks, so hiding the server from the
 * runtime is not the only guard.
 *
 * Credentials die with their runtime: `revoke(sessionKey, generation)` ends
 * exactly one runtime's credentials, so the late stop of a replaced runtime
 * never takes its successor's.
 *
 * What a credential may reach can also narrow while it lives: an agent that
 * outside text reached reads only, inside the connections' grants, until it
 * starts fresh (outsideToolLimit.ts). That is read per call, from the thread.
 */
import type { SideTurnId, ThreadId, ThreadParticipantId } from "@threadlines/contracts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import * as Effect from "effect/Effect";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";

import type { OutsideToolLimit } from "./outsideToolLimit.ts";
import {
  type RoomSideKind,
  type RoomToolName,
  SCHEDULED_RUN_TOOL_NAME,
  roomToolsFor,
} from "./roomToolAccess.ts";

export interface McpInvocationScope {
  /** The original new-chat grant, independent of visibility of the finish tool. */
  readonly scheduledRun?: true;
  /** The real thread, whatever runtime of it called. */
  readonly threadId: ThreadId;
  /** The runtime's provider session key (main, added agent, or side). */
  readonly sessionKey: ThreadId;
  /** The calling agent. Null: the thread's own agent. */
  readonly participantId: ThreadParticipantId | null;
  /** Which runtime of `sessionKey` minted this. */
  readonly generation: number;
  /** Set for a side runtime: the side turn it answers, and its kind. */
  readonly side?: { readonly sideTurnId: SideTurnId; readonly kind: RoomSideKind } | undefined;
  /** Opaque provider-runtime identity; safe to send to the renderer. */
  readonly agentId: string;
  /** May call the browser tools at `/mcp`. */
  readonly browser: boolean;
  /** May show agent pages at `/mcp/pages` (McpPagesServer). */
  readonly pages: boolean;
  /** May ask the user to run commands at `/mcp/commands` (McpCommandsServer). */
  readonly commands: boolean;
  /** May use the device tools at `/mcp/device` (McpDeviceServer). */
  readonly device: boolean;
  /** May use native Mac computer-use and real Chrome tools at `/mcp/computer` (McpComputerServer). */
  readonly computer: boolean;
  /** Room tools this credential may call at `/mcp/room`. Empty: none. */
  readonly roomTools: ReadonlySet<RoomToolName>;
  /**
   * Collapses `loadedOnDemand` tools on `/mcp/room` and `/mcp/pages` behind
   * compact per-endpoint `tool_help` / `tool_call` dispatchers (used for
   * providers that force dynamic MCP servers eager against a tight tool cap).
   */
  readonly compactDeferredTools?: boolean | undefined;
  /**
   * Set when the provider registers its tool servers for a whole folder
   * (OpenCode), so every session there can call this credential's servers:
   * a limit on any of them limits all of them.
   */
  readonly toolDirectory?: string | undefined;
  /**
   * Set per call by the room endpoint, never at minting: what outside work
   * left this agent's tools able to reach. Absent: nothing limits it.
   */
  readonly outsideLimit?: OutsideToolLimit | undefined;
}

export interface McpCredentialRequest {
  /** The runtime's provider session key. */
  readonly sessionKey: ThreadId;
  /** The browser tools. Never granted to a side runtime, whatever is asked. */
  readonly browser: boolean;
  /** The room tools this runtime's kind allows (see roomToolAccess). */
  readonly room: boolean;
  /** The page tools. Never granted to a side runtime, whatever is asked. */
  readonly pages?: boolean | undefined;
  /** `ask_user_to_run`. Never granted to a side runtime, whatever is asked. */
  readonly commands?: boolean | undefined;
  /** The device tools. Never granted to a side runtime, whatever is asked. */
  readonly device?: boolean | undefined;
  /** Native Mac computer-use and real Chrome tools. Never granted to a side runtime, whatever is asked. */
  readonly computer?: boolean | undefined;
  /**
   * A side runtime's kind. A side key without one is treated as a review,
   * the narrowest.
   */
  readonly sideKind?: RoomSideKind | undefined;
  /** A new scheduled chat: its original runtime can finish without a follow-up dispatch. */
  readonly scheduledRun?: boolean | undefined;
  /** Its main runtime gets only the app guide (roomToolsFor). */
  readonly guideOnly?: boolean | undefined;
  /** See McpInvocationScope.toolDirectory. */
  readonly toolDirectory?: string | undefined;
  /** See McpInvocationScope.compactDeferredTools. Never enabled on side runtimes. */
  readonly compactDeferredTools?: boolean | undefined;
}

export interface McpCredential {
  readonly token: string;
  /** Pass to `revoke` when this runtime stops. */
  readonly generation: number;
}

export interface McpListedRoomScope {
  readonly inRoom: boolean;
  readonly invitesOn: boolean;
  readonly threadsOn: boolean;
  /** The tools that read chats were listed (CHAT_READ_TOOL_NAMES). */
  readonly readsChats?: boolean | undefined;
  readonly hasLinkedComputers?: boolean | undefined;
  readonly hasAssistantReceivers?: boolean | undefined;
  readonly hasProjectNotes?: boolean | undefined;
  readonly noteWriteOn?: boolean | undefined;
}

export interface McpSessionRegistryShape {
  /**
   * Mint the credential for one provider runtime. A room agent's key maps
   * back to its thread, so its browser tools drive the browser the user has
   * open for that thread.
   */
  readonly credentialFor: (request: McpCredentialRequest) => Effect.Effect<McpCredential>;
  readonly resolve: (token: string) => Effect.Effect<McpInvocationScope | null>;
  /**
   * The runtime `generation` of `sessionKey` stopped: its credential stops
   * working. Another runtime of the same key keeps its own.
   */
  readonly revoke: (sessionKey: ThreadId, generation: number) => Effect.Effect<void>;
  /** True while at least one live credential belongs to `(sessionKey, generation)`. */
  readonly isLive: (sessionKey: ThreadId, generation: number) => Effect.Effect<boolean>;
  /** Opaque runtime ID for session-scoped delivery. Withhold it during overlapping restarts. */
  readonly soleAgentId: (sessionKey: ThreadId) => Effect.Effect<string | undefined>;
  /** Identity only, for a scheduled follow-up whose finish call can be attributed to one runtime. */
  readonly soleFollowUpRuntime: (
    sessionKey: ThreadId,
  ) => Effect.Effect<Pick<McpInvocationScope, "agentId" | "generation"> | undefined>;
  /** Subscribe to session revocations so desktop grants can be revoked immediately. */
  readonly onRevoke: (listener: (sessionKey: ThreadId, generation: number) => void) => () => void;
  /**
   * Updates whether `loadedOnDemand` tools on `/mcp/room` and `/mcp/pages`
   * collapse behind `tool_help` / `tool_call` for one live credential.
   * Ignored on side runtimes, which never enable compact dispatch.
   */
  readonly setCompactDeferredTools: (
    sessionKey: ThreadId,
    generation: number,
    enabled: boolean,
  ) => Effect.Effect<void>;
  /** Every live credential whose tool servers are registered for `directory`. */
  readonly sharingDirectory: (
    directory: string,
  ) => Effect.Effect<ReadonlyArray<McpInvocationScope>>;
  /**
   * Records which optional room-endpoint tool groups were listed for a live
   * main runtime (including runtimes recovered directly by ProviderService).
   */
  readonly recordListedRoomScope: (
    sessionKey: ThreadId,
    generation: number,
    scope: McpListedRoomScope,
  ) => Effect.Effect<void>;
  /** The optional room-endpoint groups last listed for `sessionKey`, if any. */
  readonly lastListedRoomScope: (
    sessionKey: ThreadId,
  ) => Effect.Effect<McpListedRoomScope | undefined>;
  /** Clears a recorded room-endpoint listing when it still matches `expected` (if given). */
  readonly clearListedRoomScope: (
    sessionKey: ThreadId,
    expected?: McpListedRoomScope,
  ) => Effect.Effect<void>;
}

/**
 * One registry for the process, in the shape RealtimeAudioHub already uses.
 *
 * Not a layered service, because threading it through the environment would put
 * it in the requirements of every provider driver -- and a driver does not
 * depend on this, it just needs to ask one question of something the process
 * has exactly one of. The credentials are secrets held in memory; there is no
 * second instance to want.
 */
export const makeMcpSessionRegistry = (): McpSessionRegistryShape => {
  const byToken = new Map<string, { scope: McpInvocationScope; readonly lockedDown: boolean }>();
  const revokeListeners = new Set<(sessionKey: ThreadId, generation: number) => void>();
  const listedRoomScopeBySession = new Map<
    ThreadId,
    { readonly generation: number; readonly scope: McpListedRoomScope }
  >();
  let nextGeneration = 1;

  /** Count all live credentials before testing eligibility so a restart never picks a winner. */
  const soleCredential = (sessionKey: ThreadId) => {
    const live = [...byToken.values()].filter(({ scope }) => scope.sessionKey === sessionKey);
    return live.length === 1 ? live[0] : undefined;
  };

  return {
    credentialFor: (request) =>
      Effect.sync(() => {
        // 32 bytes because this is the only thing standing between one agent
        // and another agent's browser, and it costs nothing to make guessing
        // hopeless rather than merely hard.
        const token = randomBytes(32).toString("base64url");
        const generation = nextGeneration++;
        const target = parseSessionKey(request.sessionKey);
        const side =
          target.kind === "side"
            ? { sideTurnId: target.sideTurnId, kind: request.sideKind ?? ("review" as const) }
            : undefined;
        // Locked down if either the key or the caller says so.
        const sideKind = side?.kind ?? request.sideKind;
        const lockedDown = sideKind !== undefined;
        byToken.set(token, {
          lockedDown,
          scope: {
            threadId: target.threadId,
            sessionKey: request.sessionKey,
            participantId: target.participantId,
            generation,
            ...(request.scheduledRun === true && !lockedDown
              ? { scheduledRun: true as const }
              : {}),
            ...(side !== undefined ? { side } : {}),
            agentId: `agent-${randomBytes(12).toString("base64url")}`,
            browser: request.browser && !lockedDown,
            pages: request.pages === true && !lockedDown,
            commands: request.commands === true && !lockedDown,
            device: request.device === true && !lockedDown,
            computer: request.computer === true && !lockedDown,
            roomTools: new Set(
              request.room
                ? roomToolsFor(sideKind, {
                    scheduledRun: request.scheduledRun,
                    guideOnly: request.guideOnly,
                  })
                : [],
            ),
            ...(request.toolDirectory !== undefined
              ? { toolDirectory: request.toolDirectory }
              : {}),
            ...(request.compactDeferredTools === true && !lockedDown
              ? { compactDeferredTools: true }
              : {}),
          },
        });
        if (request.room && !lockedDown) {
          listedRoomScopeBySession.delete(request.sessionKey);
        }
        return { token, generation };
      }),
    resolve: (token) =>
      Effect.sync(() => {
        if (token === "") {
          return null;
        }
        // Compared against every credential in constant time rather than looked
        // up: a map lookup leaks how much of a guess was right through how long
        // it took, and there are only ever a handful of these.
        const candidate = Buffer.from(token);
        for (const [known, entry] of byToken) {
          const knownBuffer = Buffer.from(known);
          if (knownBuffer.length !== candidate.length) {
            continue;
          }
          if (timingSafeEqual(knownBuffer, candidate)) {
            return entry.scope;
          }
        }
        return null;
      }),
    revoke: (sessionKey, generation) =>
      Effect.sync(() => {
        for (const [token, entry] of byToken) {
          if (entry.scope.sessionKey === sessionKey && entry.scope.generation === generation) {
            byToken.delete(token);
          }
        }
        const recorded = listedRoomScopeBySession.get(sessionKey);
        if (recorded !== undefined && recorded.generation === generation) {
          listedRoomScopeBySession.delete(sessionKey);
        }
        for (const listener of revokeListeners) {
          try {
            listener(sessionKey, generation);
          } catch {
            // Never let one revoke listener block credential teardown.
          }
        }
      }),
    isLive: (sessionKey, generation) =>
      Effect.sync(() => {
        for (const entry of byToken.values()) {
          if (entry.scope.sessionKey === sessionKey && entry.scope.generation === generation) {
            return true;
          }
        }
        return false;
      }),
    soleAgentId: (sessionKey) => Effect.sync(() => soleCredential(sessionKey)?.scope.agentId),
    soleFollowUpRuntime: (sessionKey) =>
      Effect.sync(() => {
        const entry = soleCredential(sessionKey);
        if (!entry || entry.lockedDown) return;
        const { scope } = entry;
        // A folder credential can be called by another session in the same directory.
        if (scope.toolDirectory !== undefined || !scope.roomTools.has(SCHEDULED_RUN_TOOL_NAME))
          return;
        return { agentId: scope.agentId, generation: scope.generation };
      }),
    onRevoke: (listener) => {
      revokeListeners.add(listener);
      return () => {
        revokeListeners.delete(listener);
      };
    },
    setCompactDeferredTools: (sessionKey, generation, enabled) =>
      Effect.sync(() => {
        const nextEnabled = enabled === true;
        for (const entry of byToken.values()) {
          if (entry.scope.sessionKey === sessionKey && entry.scope.generation === generation) {
            if (entry.lockedDown) continue;
            if ((entry.scope.compactDeferredTools === true) === nextEnabled) continue;
            const { compactDeferredTools: _prev, ...rest } = entry.scope;
            entry.scope = nextEnabled ? { ...rest, compactDeferredTools: true } : rest;
          }
        }
      }),
    sharingDirectory: (directory) =>
      Effect.sync(() =>
        [...byToken.values()]
          .map((entry) => entry.scope)
          .filter((scope) => scope.toolDirectory === directory),
      ),
    recordListedRoomScope: (sessionKey, generation, scope) =>
      Effect.sync(() => {
        const current = listedRoomScopeBySession.get(sessionKey);
        if (current === undefined || generation >= current.generation) {
          listedRoomScopeBySession.set(sessionKey, { generation, scope });
        }
      }),
    lastListedRoomScope: (sessionKey) =>
      Effect.sync(() => listedRoomScopeBySession.get(sessionKey)?.scope),
    clearListedRoomScope: (sessionKey, expected) =>
      Effect.sync(() => {
        if (
          expected === undefined ||
          listedRoomScopeBySession.get(sessionKey)?.scope === expected
        ) {
          listedRoomScopeBySession.delete(sessionKey);
        }
      }),
  };
};

export const mcpSessionRegistry: McpSessionRegistryShape = makeMcpSessionRegistry();
