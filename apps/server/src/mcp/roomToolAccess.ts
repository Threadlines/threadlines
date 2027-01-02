/**
 * Which room tools a runtime may use.
 *
 * One table, read by everything that has to agree on it: the credential
 * registry (what a token may call), the room endpoint (what a handler
 * refuses), Claude's `allowedTools` and deny-by-default hook, and Codex's
 * `enabled_tools`. A side runtime is listed the tools its kind allows and is
 * also refused the others at the endpoint, so a runtime that ignores its list
 * still cannot reach them.
 *
 * The thread tools (child threads) and the
 * schedule tools ride on the same endpoint and
 * are main-runtime only: a side runtime answers one question read-only and
 * never starts or steers other threads. Main runtimes can receive a scheduled
 * follow-up without restarting. The finish handler verifies each dispatch.
 */

/** The room endpoint's name, as each provider namespaces its tools. */
export const ROOM_MCP_SERVER_NAME = "threadlines_room";

/** Only an interactive thread can request user-confirmed actions or look up archived threads. */
export const THREAD_ACTION_TOOL_NAMES = ["thread_request_action", "thread_archived"] as const;

/** Tools for working with threads, including confirmed actions and moves. */
export const THREAD_TOOL_NAMES = [
  "thread_agents",
  "thread_start",
  "thread_list",
  "thread_search",
  "thread_read",
  "thread_send",
  "thread_peer_send",
  "thread_peer_inbox",
  "thread_stop",
  "thread_wrap",
  ...THREAD_ACTION_TOOL_NAMES,
  "thread_move",
] as const;

/**
 * The thread tools that only find and read chats. They keep working with
 * agent-started threads off, by the user's choice for reading chats
 * (docs/design/reading-chats.md).
 */
export const CHAT_READ_TOOL_NAMES = ["thread_search", "thread_read"] as const;

/** Tools for this computer's scheduled tasks, including requests for deletion. */
export const SCHEDULE_TOOL_NAMES = [
  "schedule_list",
  "schedule_create",
  "schedule_update",
  "schedule_delete",
] as const;

/** A scheduled run's own tool: whether its run had anything to report. */
export const SCHEDULED_RUN_TOOL_NAME = "scheduled_run_finish";

/** Agents' guide to Threadlines itself (guideTools.ts). */
export const GUIDE_TOOL_NAME = "app_guide";

/** A nonblocking question for the caller's own chat. */
export const CHOICE_TOOL_NAME = "ask_choice";

/** Asking to change Threadlines settings, on a card the user answers (settingsChangeTools.ts). */
export const SETTINGS_CHANGE_TOOL_NAME = "settings_change";

/** Asking the user for a key on a private card (secretRequestTools.ts). */
export const SECRET_REQUEST_TOOL_NAME = "secret_request";

/** Alerting the user's assistants when the turn ends, when asked to (alertAssistantsTools.ts). */
export const ALERT_ASSISTANTS_TOOL_NAME = "alert_assistants";

/** Reading a project note, and writing one (projectNoteTools.ts). */
export const PROJECT_NOTE_READ_TOOL_NAME = "project_note_read";
export const PROJECT_NOTE_WRITE_TOOL_NAME = "project_note_write";

/** The app's own tools: every local thread's own runtime gets them, room tools or not. */
export const APP_TOOL_NAMES = [
  "setup_status",
  GUIDE_TOOL_NAME,
  CHOICE_TOOL_NAME,
  SETTINGS_CHANGE_TOOL_NAME,
  SECRET_REQUEST_TOOL_NAME,
  ALERT_ASSISTANTS_TOOL_NAME,
  PROJECT_NOTE_READ_TOOL_NAME,
  PROJECT_NOTE_WRITE_TOOL_NAME,
  "pr_watch",
] as const;

/** Tools used only once another agent is in the thread (a room). */
export const MULTI_AGENT_ROOM_TOOL_NAMES = [
  "room_agents",
  "room_ask",
  "room_review",
  "room_hand_off",
  "room_history",
  "room_diff",
] as const;

/** Tools for bringing another agent into the thread. */
export const INVITE_TOOL_NAMES = ["room_available_agents", "room_invite"] as const;

export const ROOM_TOOL_NAMES = [
  ...MULTI_AGENT_ROOM_TOOL_NAMES,
  ...INVITE_TOOL_NAMES,
  ...THREAD_TOOL_NAMES,
  ...SCHEDULE_TOOL_NAMES,
  SCHEDULED_RUN_TOOL_NAME,
  ...APP_TOOL_NAMES,
] as const;
export type RoomToolName = (typeof ROOM_TOOL_NAMES)[number];

/** What a main runtime keeps with rooms, invites and agent-started threads all off. */
const GUIDE_ONLY_TOOL_NAMES = [
  ...APP_TOOL_NAMES,
  ...CHAT_READ_TOOL_NAMES,
  SCHEDULED_RUN_TOOL_NAME,
] as const;

/** Scheduled runs may report completion but cannot request thread actions or task deletion. */
const SCHEDULED_ROOM_TOOL_NAMES = ROOM_TOOL_NAMES.filter(
  (tool) =>
    tool !== "pr_watch" &&
    tool !== "schedule_delete" &&
    !THREAD_ACTION_TOOL_NAMES.some((name) => name === tool),
);

/** What kind of side runtime a credential belongs to. */
export type RoomSideKind = "ask" | "review";

/**
 * The room tools one runtime may use. A main runtime gets the interactive
 * or scheduled set (the decider still decides who may make a request).
 * With `guideOnly` (rooms, invites and agent-started threads all off)
 * it gets only the app's own tools, so it
 * can still explain why and still ask to change a setting, and those that
 * read chats, and finish a scheduled follow-up. An answerer reads
 * the room, the checkout and the guide, and changes nothing; an independent
 * reviewer reads only the checkout, never the conversation.
 */
export function roomToolsFor(
  side: RoomSideKind | undefined,
  options?: {
    readonly scheduledRun?: boolean | undefined;
    readonly guideOnly?: boolean | undefined;
  },
): ReadonlyArray<RoomToolName> {
  switch (side) {
    case undefined:
      return options?.guideOnly === true
        ? options.scheduledRun
          ? GUIDE_ONLY_TOOL_NAMES.filter((name) => name !== "pr_watch")
          : GUIDE_ONLY_TOOL_NAMES
        : options?.scheduledRun === true
          ? SCHEDULED_ROOM_TOOL_NAMES
          : ROOM_TOOL_NAMES;
    case "ask":
      return ["room_history", "room_diff", GUIDE_TOOL_NAME];
    case "review":
      return ["room_diff"];
  }
}

/**
 * What a runtime's start input asks of the room endpoint: whether to attach
 * it, and whether with the app guide alone (`guideTools` without
 * `roomTools`, ProviderSessionStartInput). A side runtime only ever gets what
 * `roomTools` gives it.
 */
export function roomEndpointGrant(
  input: { readonly roomTools?: boolean | undefined; readonly guideTools?: boolean | undefined },
  side: RoomSideKind | undefined,
): { readonly attach: boolean; readonly guideOnly: boolean } {
  const roomTools = input.roomTools === true;
  const guideOnly = !roomTools && input.guideTools === true && side === undefined;
  return { attach: roomTools || guideOnly, guideOnly };
}

/** A room tool as Claude names it (`mcp__<server>__<tool>`). */
export const claudeRoomToolId = (tool: RoomToolName): string =>
  `mcp__${ROOM_MCP_SERVER_NAME}__${tool}`;

/** The side kind a provider runtime's lockdown asks for. */
export function roomSideKindOf(
  lockdown: "side-answer" | "side-review" | undefined,
): RoomSideKind | undefined {
  switch (lockdown) {
    case undefined:
      return undefined;
    case "side-answer":
      return "ask";
    case "side-review":
      return "review";
  }
}
