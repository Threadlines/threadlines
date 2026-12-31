/**
 * Which apps may allow what an agent asks for: an approval, or more access
 * than its chat has now. Declining, cancelling and lowering access work from
 * anywhere.
 *
 * An agent can drive a browser on its own computer, so a tab there that is
 * signed in to Threadlines could answer the agent's own request. While the
 * desktop app runs the server, only its own window counts on this computer.
 * Devices elsewhere all count, browsers included. A server without the app
 * takes any of them, since a browser may be all its user has.
 *
 * This stops an agent from pressing the button, not from everything such a
 * tab can do: it can still open a terminal or start a chat with full access.
 * A device paired through the relay counts as elsewhere, because the relay
 * doesn't say where it is.
 */
import {
  APPROVE_FROM_SAME_COMPUTER_DETAIL,
  type AuthClientMetadata,
  type AuthSessionRole,
  type ClientOrchestrationCommand,
  type MessageId,
  type OrchestrationDispatchCommandError,
  type OrchestrationThread,
  RELAY_DEVICE_SESSION_SUBJECT,
  type RuntimeMode,
  type ServerAuthSessionMethod,
  type ThreadId,
} from "@threadlines/contracts";
import { mayRaiseAccessWhenSent } from "@threadlines/shared/queuedFollowUps";
import { exceedsRuntimeMode } from "@threadlines/shared/runtimeMode";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  DESKTOP_BOOTSTRAP_SUBJECT,
  isLoopbackAddress,
  isPairedDeviceSession,
  thisComputerAddresses,
} from "../auth/utils.ts";
import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import { toDispatchCommandError } from "./Normalizer.ts";
import { readThreadState } from "./threadState.ts";

export interface ApprovalClientSession {
  readonly subject: string;
  readonly role: AuthSessionRole;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
  /**
   * Where this connection comes from (webSocketRemoteAddress). Not the address
   * kept from sign-in: once the network changes, that can be another device's.
   */
  readonly connectedFrom?: string | undefined;
}

/**
 * The desktop app on another computer, which over SSH comes from this one's own
 * address. It signs in under a name no browser uses (DesktopSshRemoteApi), and
 * before December 2026 under none, where a browser always gives one. A page in
 * the app's browser panel can say Electron, so that alone proves nothing.
 */
const isAppOverSsh = (session: ApprovalClientSession): boolean =>
  isPairedDeviceSession(session) &&
  (session.client.userAgent === undefined || session.client.userAgent.startsWith("Threadlines ("));

export function mayAllowRequests(
  session: ApprovalClientSession,
  serverMode: "web" | "desktop",
  ownAddresses: () => ReadonlySet<string> = thisComputerAddresses,
): boolean {
  if (session.role === "peer") return false;
  if (serverMode === "web") return true;
  // A token the CLI issued, whatever subject it was given.
  if (session.client.deviceType === "bot") return false;
  if (session.subject === DESKTOP_BOOTSTRAP_SUBJECT) return true;
  if (session.subject === RELAY_DEVICE_SESSION_SUBJECT) return true;
  if (isAppOverSsh(session)) return true;
  // Without an IPv6 address's interface, which this computer's own don't carry.
  const address = session.connectedFrom?.split("%")[0];
  return address !== undefined && !isLoopbackAddress(address) && !ownAddresses().has(address);
}

export const RAISE_ACCESS_FROM_SAME_COMPUTER_DETAIL =
  "You can't raise this chat's access from a browser on the same computer, since an agent could be using it. Pick a lower level, or use the Threadlines desktop app or a paired phone.";

const REVIEW_FROM_SAME_COMPUTER_DETAIL =
  "You can't start a review in this chat from a browser on the same computer, since that could raise the chat's access. Start it in a new chat, or use the Threadlines desktop app or a paired phone.";

/** The access a waiting message would give the chat, unless it can't raise it anyway. */
const queuedAccess = (
  thread: Pick<OrchestrationThread, "queuedFollowUps">,
  messageId: MessageId,
): RuntimeMode | undefined => {
  const queued = thread.queuedFollowUps?.find((entry) => entry.messageId === messageId);
  return queued !== undefined && mayRaiseAccessWhenSent(queued) ? queued.runtimeMode : undefined;
};

/**
 * Why a client that may not allow requests can't send `command`, or undefined
 * when it can. A message carries the access it runs with, and one that waits
 * in the queue sets the chat to it, so messages are checked like the setting.
 * A chat that doesn't exist yet has no access to raise.
 */
export const allowRefusal = (
  command: ClientOrchestrationCommand,
  snapshots: Parameters<typeof readThreadState>[0],
): Effect.Effect<string | undefined, OrchestrationDispatchCommandError> => {
  switch (command.type) {
    case "thread.approval.respond":
      return Effect.succeed(
        command.decision === "decline" || command.decision === "cancel"
          ? undefined
          : APPROVE_FROM_SAME_COMPUTER_DETAIL,
      );
    case "thread.runtime-mode.set":
    case "thread.turn.start":
    case "thread.follow-up.submit":
    case "thread.follow-up.send-now": {
      if (command.type !== "thread.follow-up.send-now" && command.runtimeMode === undefined) {
        return Effect.succeed(undefined);
      }
      // Archived chats too, or one could be raised there and brought back.
      return readThreadState(snapshots, command.threadId, { includeArchived: true }).pipe(
        Effect.map(Option.getOrUndefined),
        Effect.map((thread) => {
          if (thread === undefined) return undefined;
          const runtimeMode =
            command.type === "thread.follow-up.send-now"
              ? queuedAccess(thread, command.messageId)
              : command.runtimeMode;
          return runtimeMode !== undefined && exceedsRuntimeMode(runtimeMode, thread.runtimeMode)
            ? RAISE_ACCESS_FROM_SAME_COMPUTER_DETAIL
            : undefined;
        }),
        Effect.mapError((cause) =>
          toDispatchCommandError(cause, "Failed to read the chat's access level."),
        ),
      );
    }
    default:
      return Effect.succeed(undefined);
  }
};

/**
 * Why such a client can't start a review in a chat, or undefined when it can.
 * A review runs in the session the chat's agent has and sets the chat to that
 * session's access, even if the user lowers the chat meanwhile. The app gives
 * every review a new chat, which has no access to raise.
 */
export const reviewRefusal = (
  threadId: ThreadId,
  snapshots: Parameters<typeof readThreadState>[0],
): Effect.Effect<string | undefined, ProjectionRepositoryError> =>
  readThreadState(snapshots, threadId, { includeArchived: true }).pipe(
    Effect.map((thread) => (Option.isSome(thread) ? REVIEW_FROM_SAME_COMPUTER_DETAIL : undefined)),
  );
