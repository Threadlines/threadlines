/**
 * Which apps may let agents read chats: Allow on a request, and loosening the
 * setting or a link's reading. Turning reading down, and Don't allow, work
 * from anywhere.
 *
 * An agent can drive a desktop browser, so a tab signed in to Threadlines
 * could answer the agent's own request. Only apps an agent has no hands in
 * count: this computer's own window, a phone or tablet, and the desktop app
 * on another computer. A pairing through the relay says which it is. A direct
 * connection says so by its browser's name, which the desktop app gives as
 * Electron, and by its kind of sign-in: the app keeps a token, a page in a
 * browser (the browser panel's can carry that name too) a cookie. From this
 * computer's own addresses neither proves enough, except on a server that no
 * desktop app runs, where it is an app connected over SSH.
 */
import type {
  AuthClientMetadata,
  AuthSessionRole,
  ChatReadAccess,
  ServerAuthSessionMethod,
} from "@threadlines/contracts";
import { RELAY_DEVICE_SESSION_SUBJECT } from "@threadlines/contracts";

import { DESKTOP_BOOTSTRAP_SUBJECT, thisComputerAddresses } from "../auth/utils.ts";
import { sessionDevicePlace } from "../orchestration/messageSentFrom.ts";

export interface ReadClientSession {
  readonly subject: string;
  readonly role: AuthSessionRole;
  readonly method: ServerAuthSessionMethod;
  readonly client: AuthClientMetadata;
}

export function mayAllowChatReads(
  session: ReadClientSession,
  serverMode: "web" | "desktop",
  ownAddresses: () => ReadonlySet<string> = thisComputerAddresses,
): boolean {
  if (session.role === "peer") return false;
  if (session.subject === DESKTOP_BOOTSTRAP_SUBJECT) return true;
  const { deviceType, browser } = session.client;
  const handheld = deviceType === "mobile" || deviceType === "tablet";
  // A relay pairing's kind is "desktop" for the app; a browser's is "unknown".
  if (session.subject === RELAY_DEVICE_SESSION_SUBJECT) return handheld || deviceType === "desktop";
  if (deviceType === "bot") return false;
  const elsewhere = sessionDevicePlace(session, ownAddresses) === "elsewhere";
  if (browser === "Electron") {
    return session.method === "bearer-session-token" && (elsewhere || serverMode === "web");
  }
  return handheld && elsewhere;
}

export const ALLOW_FROM_ANOTHER_APP =
  "You can't do this from a browser, since an agent could be using it. Use the Threadlines desktop app or a paired phone.";

const OPENNESS: Readonly<Record<ChatReadAccess, number>> = { off: 0, ask: 1, allowed: 2 };

/** Whether a change lets agents read more than before without asking. */
export const loosensChatReads = (from: ChatReadAccess, to: ChatReadAccess | undefined): boolean =>
  to !== undefined && OPENNESS[to] > OPENNESS[from];
