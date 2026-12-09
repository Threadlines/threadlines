/**
 * The Settings menu: each page's entry, named by its place in the app guide's
 * catalog, with its icon and group. Paths, search params and the entry
 * redirect live in settingsPaths.ts, which the routes load at startup
 * without this catalog.
 */
import type { ComponentType } from "react";
import { placeById } from "@threadlines/shared/appPlaces";
import {
  ActivityIcon,
  ArchiveIcon,
  BellIcon,
  BotIcon,
  FileTextIcon,
  GitForkIcon,
  GitPullRequestIcon,
  GlobeIcon,
  KeyboardIcon,
  Link2Icon,
  MessagesSquareIcon,
  MousePointerClickIcon,
  PaletteIcon,
  PlugIcon,
  Settings2Icon,
  ShieldCheckIcon,
  TabletSmartphoneIcon,
} from "lucide-react";

import { SourceControlIcon } from "../Icons";
import {
  CONNECTIONS_SETTINGS_SECTION_PATH,
  HOSTED_STATIC_SETTINGS_SECTION_PATHS,
  type SettingsSectionPath,
} from "./settingsPaths";
import type { SettingsPagePlaceId } from "./settingsPlaceAvailability";

export type SettingsNavClusterId = "app" | "threads" | "agents" | "code" | "computer";

export interface SettingsNavItem {
  /** The page's place (`@threadlines/shared/appPlaces`). */
  readonly place: SettingsPagePlaceId;
  /** The page place's title. */
  readonly label: string;
  readonly to: SettingsSectionPath;
  readonly icon: ComponentType<{ className?: string }>;
  /** Which labeled cluster of the menu it sits in (SETTINGS_NAV_CLUSTERS). */
  readonly group: SettingsNavClusterId;
  /**
   * One line under the page title (and under the label in the phone index):
   * the page place's `about`.
   */
  readonly description: string;
}

/** The menu's clusters in order, each with the label drawn above it. */
export const SETTINGS_NAV_CLUSTERS: ReadonlyArray<{
  readonly id: SettingsNavClusterId;
  readonly label: string;
}> = [
  { id: "app", label: "This app" },
  { id: "threads", label: "Threads" },
  { id: "agents", label: "Agents" },
  { id: "code", label: "Code" },
  { id: "computer", label: "This computer" },
];

/** A menu entry for a page place: its label and description are the catalog's. */
function settingsNavItem(
  place: SettingsPagePlaceId,
  item: Omit<SettingsNavItem, "place" | "label" | "description">,
): SettingsNavItem {
  const page = placeById(place);
  return { ...item, place, label: page.title, description: page.about };
}

export const SETTINGS_NAV_ITEMS: ReadonlyArray<SettingsNavItem> = [
  settingsNavItem("settings.general", {
    to: "/settings/general",
    icon: Settings2Icon,
    group: "app",
  }),
  settingsNavItem("settings.appearance", {
    to: "/settings/appearance",
    icon: PaletteIcon,
    group: "app",
  }),
  settingsNavItem("settings.alerts", { to: "/settings/alerts", icon: BellIcon, group: "app" }),
  settingsNavItem("settings.browser", { to: "/settings/browser", icon: GlobeIcon, group: "app" }),
  settingsNavItem("settings.keybindings", {
    to: "/settings/keybindings",
    icon: KeyboardIcon,
    group: "app",
  }),
  settingsNavItem("settings.threads", {
    to: "/settings/threads",
    icon: MessagesSquareIcon,
    group: "threads",
  }),
  settingsNavItem("settings.archived", {
    to: "/settings/archived",
    icon: ArchiveIcon,
    group: "threads",
  }),
  settingsNavItem("settings.providers", {
    to: "/settings/providers",
    icon: BotIcon,
    group: "agents",
  }),
  settingsNavItem("settings.abilities", {
    to: "/settings/abilities",
    icon: ShieldCheckIcon,
    group: "agents",
  }),
  // The route stays /settings/plugins: links, panel memory, and the tab search param all key off it.
  settingsNavItem("settings.plugins", { to: "/settings/plugins", icon: PlugIcon, group: "agents" }),
  settingsNavItem("settings.instructions", {
    to: "/settings/instructions",
    icon: FileTextIcon,
    group: "agents",
  }),
  settingsNavItem("settings.devices", {
    to: "/settings/devices",
    icon: TabletSmartphoneIcon,
    group: "agents",
  }),
  settingsNavItem("settings.computer", {
    to: "/settings/computer",
    icon: MousePointerClickIcon,
    group: "agents",
  }),
  settingsNavItem("settings.sourceControl", {
    to: "/settings/source-control",
    icon: SourceControlIcon,
    group: "code",
  }),
  settingsNavItem("settings.commits", {
    to: "/settings/commits",
    icon: GitPullRequestIcon,
    group: "code",
  }),
  settingsNavItem("settings.worktrees", {
    to: "/settings/worktrees",
    icon: GitForkIcon,
    group: "code",
  }),
  settingsNavItem("settings.connections", {
    to: CONNECTIONS_SETTINGS_SECTION_PATH,
    icon: Link2Icon,
    group: "computer",
  }),
  settingsNavItem("settings.diagnostics", {
    to: "/settings/diagnostics",
    icon: ActivityIcon,
    group: "computer",
  }),
];

export interface SettingsNavCluster {
  readonly id: SettingsNavClusterId;
  readonly label: string;
  readonly items: ReadonlyArray<SettingsNavItem>;
}

/** The label above a cluster of the menu (and the phone index): chrome, so it can't be selected. */
export const SETTINGS_NAV_CLUSTER_LABEL_CLASS =
  "text-[11.5px] leading-4 font-medium text-muted-foreground select-none";

/** Groups menu items into their labeled clusters, in menu order, leaving out empty ones. */
export function groupSettingsNavItems(
  items: ReadonlyArray<SettingsNavItem>,
): ReadonlyArray<SettingsNavCluster> {
  return SETTINGS_NAV_CLUSTERS.flatMap((cluster) => {
    const clusterItems = items.filter((item) => item.group === cluster.id);
    return clusterItems.length > 0 ? [{ ...cluster, items: clusterItems }] : [];
  });
}

export const HOSTED_STATIC_SETTINGS_NAV_ITEMS = SETTINGS_NAV_ITEMS.filter((item) =>
  (HOSTED_STATIC_SETTINGS_SECTION_PATHS as readonly string[]).includes(item.to),
);

export function settingsSectionLabelForPath(pathname: string): string | null {
  return settingsNavItemForPath(pathname)?.label ?? null;
}

export function settingsNavItemForPath(pathname: string): SettingsNavItem | null {
  return SETTINGS_NAV_ITEMS.find((item) => item.to === pathname) ?? null;
}
