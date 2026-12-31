import { THEME_GLASS_LEVEL_DEFAULT, type UnifiedSettings } from "@threadlines/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import { placeById, placePage, type PlaceId } from "@threadlines/shared/appPlaces";
import {
  agentChatReadingMode,
  agentInvitesChoice,
  agentThreadsMode,
  agentThreadsShareWorktrees,
  roomsEnabled,
} from "@threadlines/shared/serverSettings";
import { themeGlassLevel } from "@threadlines/shared/themeGlassLevel";
import * as Equal from "effect/Equal";

/** What a restore entry reads to tell whether its setting has changed. */
export interface SettingsRestoreState {
  readonly settings: UnifiedSettings;
  /** Plain System, with no light and dark themes of the user's for it. */
  readonly themeIsDefault: boolean;
}

/**
 * One setting a page's Restore defaults puts back. `home` is its row (or, for
 * a setting with no row, its section), which decides the page it belongs to.
 */
export interface SettingsRestoreEntry {
  readonly home: PlaceId;
  /** Other rows this entry resets along with its home row. */
  readonly alsoCovers?: ReadonlyArray<PlaceId>;
  /** Its name in the confirmation. */
  readonly label: string;
  readonly changed: (state: SettingsRestoreState) => boolean;
  /** The defaults it writes. */
  readonly patch: Partial<UnifiedSettings>;
  /** The theme choice lives outside settings: the restore puts it back to System. */
  readonly resetsThemeChoice?: true;
}

type SimpleKey = {
  [K in keyof UnifiedSettings]-?: UnifiedSettings[K] extends
    | string
    | number
    | boolean
    | null
    | undefined
    ? K
    : never;
}[keyof UnifiedSettings];

/** A setting with a plain value, compared with its default. */
function plain(home: PlaceId, key: SimpleKey, label = placeById(home).title): SettingsRestoreEntry {
  return {
    home,
    label,
    changed: ({ settings }) => settings[key] !== DEFAULT_UNIFIED_SETTINGS[key],
    patch: { [key]: DEFAULT_UNIFIED_SETTINGS[key] },
  };
}

/** A model choice, compared structurally. */
function modelChoice(
  home: PlaceId,
  key:
    | "newThreadModelSelection"
    | "textGenerationModelSelection"
    | "textGenerationBackupModelSelection",
  label: string,
): SettingsRestoreEntry {
  return {
    home,
    label,
    changed: ({ settings }) =>
      !Equal.equals(settings[key] ?? null, DEFAULT_UNIFIED_SETTINGS[key] ?? null),
    patch: { [key]: DEFAULT_UNIFIED_SETTINGS[key] },
  };
}

export const SETTINGS_RESTORE_ENTRIES: ReadonlyArray<SettingsRestoreEntry> = [
  // General
  plain("general.streamReplies", "enableAssistantStreaming", "Stream replies"),
  plain("general.progressNotes", "foldProgressNotes"),
  plain("general.followUpDelivery", "followUpDelivery"),
  plain("general.numberedLists", "composerContinueNumberedLists", "Continue numbered lists"),
  plain("general.timeFormat", "timestampFormat", "Time format"),
  plain("general.changedFilesInChat", "chatChangedFilesDefaultExpanded", "Changed files in chat"),
  plain("general.agentsPanel", "autoOpenAgentsPanel", "Agents panel"),
  plain("general.wrapDiffLines", "diffWordWrap", "Wrap diff lines"),
  plain("general.hideWhitespace", "diffIgnoreWhitespace", "Diff whitespace changes"),
  // Set from the diff panel, not a row here.
  plain("general.chatAndDiffs", "diffRenderMode", "Diff layout"),
  plain("general.chatAndDiffs", "diffChangesOnly", "Diff changes-only view"),
  plain("general.terminalTextSize", "terminalFontSize", "Terminal text size"),
  plain(
    "general.terminalScreenReader",
    "terminalScreenReaderMode",
    "Terminal screen reader support",
  ),
  plain("general.keepAwake", "preventSleepDuringActiveTurns", "Keep awake during turns"),
  plain("general.addProjectStartsIn", "addProjectBaseDirectory", "Add project base directory"),
  plain("general.usageAnalytics", "usageAnalyticsEnabled", "Usage analytics"),

  // Appearance
  {
    home: "appearance.theme",
    alsoCovers: ["appearance.systemThemes"],
    label: "Theme",
    changed: ({ themeIsDefault }) => !themeIsDefault,
    patch: {},
    resetsThemeChoice: true,
  },
  {
    home: "appearance.glass",
    label: "Glass",
    changed: ({ settings }) => themeGlassLevel(settings) !== THEME_GLASS_LEVEL_DEFAULT,
    patch: { themeGlass: THEME_GLASS_LEVEL_DEFAULT },
  },
  plain("appearance.motion", "themeMotion", "Motion"),
  plain("appearance.sameEverywhere", "themeSameEverywhere", "Same theme on all my devices"),

  // Browser
  plain("general.openLinksIn", "openLinksIn", "Open links in"),
  {
    home: "general.browserPageSize",
    label: "Browser page size",
    changed: ({ settings }) => settings.browserNewTabSize !== null,
    patch: { browserNewTabSize: DEFAULT_UNIFIED_SETTINGS.browserNewTabSize },
  },
  plain("general.browserSearchEngine", "browserSearchEngine", "Browser search engine"),
  plain("general.sitesAgentsCanVisit", "agentBrowserSitePolicy", "Sites agents can visit"),

  // Threads
  {
    home: "threads.agent",
    label: "New thread agent",
    changed: ({ settings }) =>
      settings.newThreadModelSelection !== null || settings.newThreadAgentRole !== null,
    patch: {
      newThreadModelSelection: DEFAULT_UNIFIED_SETTINGS.newThreadModelSelection,
      newThreadAgentRole: DEFAULT_UNIFIED_SETTINGS.newThreadAgentRole,
    },
  },
  {
    home: "threads.room",
    label: "New thread room",
    changed: ({ settings }) => settings.newThreadRoomAgents.length > 0,
    patch: { newThreadRoomAgents: DEFAULT_UNIFIED_SETTINGS.newThreadRoomAgents },
  },
  plain("threads.mode", "newThreadInteractionMode", "Build or Plan"),
  plain("threads.access", "newThreadRuntimeMode", "New thread access"),
  plain("threads.startIn", "defaultThreadEnvMode", "Start in"),
  {
    home: "threads.worktreesFrom",
    label: "New worktrees from",
    // The branch counts too: a named branch picked and then Default again
    // keeps the name, and the restore clears it.
    changed: ({ settings }) =>
      settings.newWorktreeBase.from !== DEFAULT_UNIFIED_SETTINGS.newWorktreeBase.from ||
      settings.newWorktreeBase.branch !== DEFAULT_UNIFIED_SETTINGS.newWorktreeBase.branch,
    patch: { newWorktreeBase: DEFAULT_UNIFIED_SETTINGS.newWorktreeBase },
  },
  {
    home: "threads.usageSwitchAccounts",
    label: placeById("threads.usageSwitchAccounts").title,
    changed: ({ settings }) => settings.usageSwitchAccounts.length > 0,
    patch: { usageSwitchAccounts: DEFAULT_UNIFIED_SETTINGS.usageSwitchAccounts },
  },
  {
    home: "threads.usageSwitchBackups",
    label: placeById("threads.usageSwitchBackups").title,
    changed: ({ settings }) => settings.usageSwitchBackups.length > 0,
    patch: { usageSwitchBackups: DEFAULT_UNIFIED_SETTINGS.usageSwitchBackups },
  },
  plain(
    "threads.continueAfterUsageLimits",
    "continueAfterUsageLimits",
    "Continue after usage limits",
  ),
  plain("threads.continueAfterRestart", "continueAfterRestart"),
  {
    home: "threads.startWhileTyping",
    label: placeById("threads.startWhileTyping").title,
    changed: ({ settings }) => settings.startAgentsWhileTyping === false,
    patch: { startAgentsWhileTyping: true },
  },
  modelChoice("threads.writingModel", "textGenerationModelSelection", "Writing model"),
  modelChoice(
    "threads.backupWritingModel",
    "textGenerationBackupModelSelection",
    "Backup writing model",
  ),
  plain("threads.wrapUpIdle", "wrapUpIdleThreads", "Wrap up idle threads"),
  plain("threads.wrapUpMerged", "wrapUpThreadsOnPullRequestSettled", "Wrap up merged threads"),
  plain("threads.wrapUpChildren", "wrapUpChildThreadsOnFinish", "Wrap up finished child threads"),
  plain("threads.confirmArchive", "confirmThreadArchive", "Confirm archive"),
  plain("threads.confirmDelete", "confirmThreadDelete", "Confirm delete"),
  plain("threads.yourTurnSidebar", "enableYourTurnSidebar"),
  plain("threads.generalChats", "generalChatsPlacement"),
  // Set from the sidebar, not a row here.
  plain("threads.sidebar", "sidebarThreadPreviewCount", "Visible threads"),

  // Agent abilities
  {
    home: "threads.agentThreads",
    label: placeById("threads.agentThreads").title,
    changed: ({ settings }) => agentThreadsMode(settings) !== "ask",
    patch: { agentThreads: "ask" },
  },
  {
    home: "threads.agentThreadsShareWorktrees",
    label: placeById("threads.agentThreadsShareWorktrees").title,
    changed: ({ settings }) => agentThreadsShareWorktrees(settings),
    patch: { agentThreadsShareWorktrees: false },
  },
  {
    home: "threads.agentChatReading",
    label: placeById("threads.agentChatReading").title,
    changed: ({ settings }) => agentChatReadingMode(settings) !== "ask",
    patch: { agentChatReading: "ask" },
  },
  {
    home: "threads.agentPages",
    label: placeById("threads.agentPages").title,
    changed: ({ settings }) => settings.enableAgentPages === false,
    patch: { enableAgentPages: true },
  },
  {
    home: "threads.claudeArtifacts",
    label: "Claude artifacts",
    changed: ({ settings }) => settings.enableClaudeArtifacts === true,
    patch: { enableClaudeArtifacts: false },
  },
  {
    home: "threads.commandRequests",
    label: placeById("threads.commandRequests").title,
    changed: ({ settings }) => settings.enableCommandRequests === false,
    patch: { enableCommandRequests: true },
  },
  {
    home: "threads.enableRooms",
    label: placeById("threads.enableRooms").title,
    changed: ({ settings }) => !roomsEnabled(settings),
    patch: { enableRooms: true },
  },
  {
    home: "threads.agentInvites",
    label: placeById("threads.agentInvites").title,
    changed: ({ settings }) => agentInvitesChoice(settings) !== "ask",
    patch: { agentInvites: "ask" },
  },
  plain("instructions.notesMode", "projectNotes"),
];

/**
 * Rows on a page with Restore defaults that it leaves alone, and why.
 */
export const SETTINGS_RESTORE_EXCLUDED_PLACES: ReadonlyArray<PlaceId> = [
  // Actions and read-only rows.
  "general.version",
  "general.reportProblem",
  "general.github",
  "general.phoneSettings",
  "general.downloadedModels",
  "general.clearBrowserData",
  "browser.clearCachedFiles",
  // Restoring defaults must not change which builds install.
  "general.updateTrack",
  // Never covered. The last two are the desktop app's own settings.
  "general.speechModel",
  "general.holdToRecord",
  "general.keepAwakeForScheduledTasks",
  "general.runInBackground",
  // Switching it swaps which sign-ins the browser uses.
  "general.browserSignIns",
];

/** The pages with a Restore defaults button: those with any entry. */
export const SETTINGS_RESTORE_PAGE_IDS: ReadonlySet<string> = new Set<string>(
  SETTINGS_RESTORE_ENTRIES.map((entry) => placePage(entry.home).id),
);

/** What `pageId`'s Restore defaults resets. */
export function settingsRestoreEntriesForPage(
  pageId: PlaceId,
): ReadonlyArray<SettingsRestoreEntry> {
  return SETTINGS_RESTORE_ENTRIES.filter((entry) => placePage(entry.home).id === pageId);
}
