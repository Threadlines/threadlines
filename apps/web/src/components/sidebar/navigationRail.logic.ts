/**
 * The app's destinations, as the rail (wide screens) and the phone sheet's
 * row of icons both offer them. Pure: which one a route selects.
 */
import {
  CalendarClockIcon,
  ChartColumnIcon,
  CircleDotIcon,
  CirclePlayIcon,
  GitPullRequestIcon,
  InboxIcon,
  type LucideIcon,
  MessagesSquareIcon,
  SettingsIcon,
  SquareTerminalIcon,
  WaypointsIcon,
} from "lucide-react";

export type NavigationDestinationId =
  | "threads"
  | "chats"
  | "terminals"
  | "pull-requests"
  | "issues"
  | "ci"
  | "fleet"
  | "scheduled"
  | "usage"
  | "settings";

/** Each destination's name, as its button's tooltip and accessible name say it. */
export const NAVIGATION_DESTINATION_LABELS: Record<NavigationDestinationId, string> = {
  threads: "Threads",
  chats: "General Chats",
  terminals: "Terminals",
  "pull-requests": "Pull Requests",
  issues: "Issues",
  ci: "CI",
  fleet: "Fleet",
  scheduled: "Scheduled",
  usage: "Usage",
  settings: "Settings",
};

/** Each destination's glyph, in the rail and wherever a link names the destination. */
export const NAVIGATION_DESTINATION_ICONS: Record<NavigationDestinationId, LucideIcon> = {
  threads: InboxIcon,
  chats: MessagesSquareIcon,
  terminals: SquareTerminalIcon,
  "pull-requests": GitPullRequestIcon,
  issues: CircleDotIcon,
  ci: CirclePlayIcon,
  fleet: WaypointsIcon,
  scheduled: CalendarClockIcon,
  usage: ChartColumnIcon,
  settings: SettingsIcon,
};

/**
 * Each destination's name under its icon on a phone, which can't hover for
 * the tooltip: short enough for all of them to share the sheet's row.
 */
export const NAVIGATION_DESTINATION_SHORT_LABELS: Record<NavigationDestinationId, string> = {
  threads: "Threads",
  chats: "Chats",
  terminals: "Shells",
  "pull-requests": "PRs",
  issues: "Issues",
  ci: "CI",
  fleet: "Fleet",
  scheduled: "Scheduled",
  usage: "Usage",
  settings: "Settings",
};

/** Top to bottom in the rail, left to right on a phone. Settings sits apart, at the end. */
export const NAVIGATION_DESTINATION_ORDER: readonly NavigationDestinationId[] = [
  "threads",
  "chats",
  "terminals",
  "pull-requests",
  "issues",
  "ci",
  "fleet",
  "scheduled",
  "usage",
  "settings",
];

function isUnder(pathname: string, base: string): boolean {
  return pathname === base || pathname.startsWith(`${base}/`);
}

/**
 * The destination the rail shows selected: Threads for home, a thread or a
 * draft. A general chat open in the main view selects General Chats instead,
 * where it lives, unless this device lists the chats in a section of Threads
 * (`generalChatsInThreads`): then the chat, and the old General Chats page's
 * address, are Threads too.
 */
export function resolveSelectedDestination(input: {
  readonly pathname: string;
  readonly openThreadIsGeneralChat: boolean;
  readonly generalChatsInThreads: boolean;
}): NavigationDestinationId {
  const { pathname } = input;
  const chats = input.generalChatsInThreads ? "threads" : "chats";
  if (isUnder(pathname, "/settings")) return "settings";
  if (isUnder(pathname, "/chats")) return chats;
  if (isUnder(pathname, "/terminals")) return "terminals";
  if (isUnder(pathname, "/pull-requests")) return "pull-requests";
  if (isUnder(pathname, "/issues")) return "issues";
  if (isUnder(pathname, "/ci")) return "ci";
  if (isUnder(pathname, "/fleet")) return "fleet";
  if (isUnder(pathname, "/scheduled")) return "scheduled";
  if (isUnder(pathname, "/usage")) return "usage";
  return input.openThreadIsGeneralChat ? chats : "threads";
}
