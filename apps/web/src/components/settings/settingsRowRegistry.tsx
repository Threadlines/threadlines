import type { ComponentType } from "react";

import {
  AlertKindRow,
  AlertSoundRow,
  AlertsOnThisDeviceRow,
  AlertsQuietAtComputerRow,
} from "../../pushAlerts/PushAlertsSettings";
import {
  ThemeGlassRow,
  ThemeMotionRow,
  ThemeSameEverywhereRow,
} from "../theme/ui/ThemeSettingsRows";
import { ThemeSystemPairRow } from "../theme/ui/ThemeSystemPairRow";
import { KeepAwakeForScheduledTasksRow, RunInBackgroundRow } from "./DesktopBackgroundRows";
import { AgentDeviceAccessRow, UseDevicesRow } from "./DevicesSettings";
import {
  InspectWindowsRow,
  InteractWindowsRow,
  WindowsLaunchRow,
  WindowsForegroundRow,
  WindowsApprovalsRow,
  MacApprovalsRow,
  ChromeApprovalsRow,
  ControlMacAppsRow,
  ControlRealChromeRow,
} from "./ComputerSettings";
import { DownloadedModelsRow, HoldToRecordRow, SpeechModelRow } from "./DictationSettings";
import type { SettingsRowPlaceId } from "./settingsPlaceAvailability";
import { ProjectNotesModeRow } from "./ProjectNotesSection";
import { UsageSwitchAccountsRow } from "./UsageSwitchAccountsRow";
import {
  AddProjectStartsInRow,
  AgentBrowserSitesRow,
  BrowserSignInsRow,
  AgentsPanelRow,
  FoldProgressNotesRow,
  AssistantStreamingRow,
  BrowserPageSizeRow,
  BrowserSearchEngineRow,
  ChangedFilesInChatRow,
  ClearBrowserDataRow,
  FollowUpDeliveryRow,
  NumberedListsRow,
  GitHubRepositoryRow,
  ReportProblemRow,
  HideWhitespaceRow,
  OpenLinksRow,
  PhoneSettingsRow,
  PreventSleepRow,
  TerminalScreenReaderRow,
  TerminalTextSizeRow,
  TimeFormatRow,
  UpdateTrackRow,
  UsageAnalyticsRow,
  VersionRow,
  WrapDiffLinesRow,
} from "./SettingsPanels";
import {
  AgentGitCommitsRow,
  AgentGitForcePushRow,
  AgentGitPullRequestsRow,
  AgentGitPushRow,
  AgentGitTrailersRow,
  AutoCleanupWorktreesDeleteBranchRow,
  AutoCleanupWorktreesRow,
  WorktreeStorageRow,
  RebuildDependenciesRow,
  BuildFilesLimitRow,
  AutoNameWorktreeBranchesRow,
  BranchPrefixRow,
  DefaultBranchPushPolicyRow,
  DefaultCommitActionRow,
  FetchIntervalRow,
  FetchPruneRow,
  FollowPrTemplatesRow,
  GitBinaryPathRow,
  JjBinaryPathRow,
  OpenPanelByDefaultRow,
  PullRequestAutoFixDefaultRow,
  PullRequestAutoFixMaxRoundsRow,
  RemoteProtocolRow,
  RemoveAgentCreditsOnMergeRow,
  ReviewModelRow,
  WorktreeSubmodulesRow,
  WorktreesDirectoryRow,
  WriterModelRow,
  WritingStyleRow,
} from "./SourceControlSettings";
import { AgentChatReadingRow } from "./AgentChatReadingRow";
import { ProviderSuggestionsRow } from "./ProviderSuggestionsSection";
import { SidebarLayoutRow } from "./SidebarLayoutRow";
import {
  AgentInvitesRow,
  AgentPagesRow,
  AgentThreadsRow,
  AgentThreadsShareWorktreesRow,
  BackupWritingModelRow,
  ClaudeArtifactsRow,
  ClaudeCodeModeRow,
  ClaudeWorkflowSizeRow,
  CommandRequestsRow,
  ConfirmArchiveRow,
  ConfirmDeleteRow,
  ContinueAfterUsageLimitsRow,
  ContinueAfterRestartRow,
  DefaultThreadEnvModeRow,
  GeneralChatsPlacementRow,
  NewThreadAccessRow,
  NewThreadAgentRow,
  NewThreadModeRow,
  NewThreadRoomRow,
  NewWorktreeBaseRow,
  RoomsRow,
  StartAgentsWhileTypingRow,
  UsageSwitchBackupsRow,
  WrapUpChildThreadsRow,
  WrapUpIdleThreadsRow,
  WrapUpMergedThreadsRow,
  WritingModelRow,
} from "./ThreadsSettings";

/**
 * How the settings search draws each settings row.
 *
 * - `live`: the row's own component, the one its page draws, so a result is
 *   the real switch, menu or field and works where it stands.
 * - `link`: the row's state belongs to its page (a list it shares, a scope
 *   the page picks, dialogs the page owns), so a result names it and opens
 *   the page at it instead.
 *
 * Typed over every settings row in the catalog: a new row doesn't compile
 * until it says which it is.
 */
export type SettingsRowEntry =
  | { readonly kind: "live"; readonly Row: ComponentType }
  | { readonly kind: "link" };

const live = (Row: ComponentType): SettingsRowEntry => ({ kind: "live", Row });
const LINK: SettingsRowEntry = { kind: "link" };

export const SETTINGS_ROWS = {
  // General
  "general.alertSound": live(AlertSoundRow),
  "general.alertsOnThisDevice": live(AlertsOnThisDeviceRow),
  "general.alertNeedsYou": live(() => <AlertKindRow kind="needs_you" />),
  "general.alertFinished": live(() => <AlertKindRow kind="finished" />),
  "general.alertFailed": live(() => <AlertKindRow kind="failed" />),
  "general.alertsQuietAtComputer": live(AlertsQuietAtComputerRow),
  "general.streamReplies": live(AssistantStreamingRow),
  "general.progressNotes": live(FoldProgressNotesRow),
  "general.followUpDelivery": live(FollowUpDeliveryRow),
  "general.numberedLists": live(NumberedListsRow),
  "general.timeFormat": live(TimeFormatRow),
  "general.changedFilesInChat": live(ChangedFilesInChatRow),
  "general.agentsPanel": live(AgentsPanelRow),
  "general.wrapDiffLines": live(WrapDiffLinesRow),
  "general.hideWhitespace": live(HideWhitespaceRow),
  "general.terminalTextSize": live(TerminalTextSizeRow),
  "general.terminalScreenReader": live(TerminalScreenReaderRow),
  "general.speechModel": live(SpeechModelRow),
  "general.holdToRecord": live(HoldToRecordRow),
  "general.downloadedModels": live(DownloadedModelsRow),
  "general.keepAwake": live(PreventSleepRow),
  "general.keepAwakeForScheduledTasks": live(KeepAwakeForScheduledTasksRow),
  "general.runInBackground": live(RunInBackgroundRow),
  "general.addProjectStartsIn": live(AddProjectStartsInRow),
  "general.openLinksIn": live(OpenLinksRow),
  "general.browserPageSize": live(BrowserPageSizeRow),
  "general.browserSearchEngine": live(BrowserSearchEngineRow),
  "general.sitesAgentsCanVisit": live(AgentBrowserSitesRow),
  "general.browserSignIns": live(BrowserSignInsRow),
  "general.clearBrowserData": live(ClearBrowserDataRow),
  "browser.clearCachedFiles": LINK,
  "general.version": live(VersionRow),
  "general.updateTrack": live(UpdateTrackRow),
  "general.usageAnalytics": live(UsageAnalyticsRow),
  "general.reportProblem": live(ReportProblemRow),
  "general.github": live(GitHubRepositoryRow),
  "general.phoneSettings": live(PhoneSettingsRow),
  // Appearance: the gallery's filter and dialogs are the page's, so a result opens it.
  "appearance.theme": LINK,
  "appearance.sameEverywhere": live(ThemeSameEverywhereRow),
  "appearance.systemThemes": live(ThemeSystemPairRow),
  "appearance.glass": live(ThemeGlassRow),
  "appearance.motion": live(ThemeMotionRow),
  // Threads
  "threads.agent": live(NewThreadAgentRow),
  "threads.room": live(NewThreadRoomRow),
  "threads.mode": live(NewThreadModeRow),
  "threads.access": live(NewThreadAccessRow),
  "threads.startIn": live(DefaultThreadEnvModeRow),
  "threads.worktreesFrom": live(NewWorktreeBaseRow),
  "threads.agentThreads": live(AgentThreadsRow),
  "threads.agentThreadsShareWorktrees": live(AgentThreadsShareWorktreesRow),
  "threads.agentChatReading": live(AgentChatReadingRow),
  "threads.agentPages": live(AgentPagesRow),
  "threads.claudeArtifacts": live(ClaudeArtifactsRow),
  "threads.claudeWorkflowSize": live(ClaudeWorkflowSizeRow),
  "threads.claudeCodeMode": live(ClaudeCodeModeRow),
  "threads.usageSwitchAccounts": live(UsageSwitchAccountsRow),
  "threads.usageSwitchBackups": live(UsageSwitchBackupsRow),
  "threads.continueAfterUsageLimits": live(ContinueAfterUsageLimitsRow),
  "threads.continueAfterRestart": live(ContinueAfterRestartRow),
  "threads.commandRequests": live(CommandRequestsRow),
  "threads.startWhileTyping": live(StartAgentsWhileTypingRow),
  "threads.enableRooms": live(RoomsRow),
  "threads.agentInvites": live(AgentInvitesRow),
  "threads.writingModel": live(WritingModelRow),
  "threads.backupWritingModel": live(BackupWritingModelRow),
  "threads.wrapUpIdle": live(WrapUpIdleThreadsRow),
  "threads.wrapUpMerged": live(WrapUpMergedThreadsRow),
  "threads.wrapUpChildren": live(WrapUpChildThreadsRow),
  "threads.confirmArchive": live(ConfirmArchiveRow),
  "threads.confirmDelete": live(ConfirmDeleteRow),
  "threads.yourTurnSidebar": live(SidebarLayoutRow),
  "threads.generalChats": live(GeneralChatsPlacementRow),
  // Agent abilities: one setting for every project on this computer.
  "instructions.notesMode": live(() => <ProjectNotesModeRow />),
  // Archives: each row reads the page's archived and inactive thread lists.
  "archived.autoArchive": LINK,
  "archived.archiveNow": LINK,
  "archived.deleteOld": LINK,
  // Plugins & Skills: the page picks the computer and project they apply to.
  "plugins.marketplaceSources": LINK,
  "plugins.mcpContext": LINK,
  // Source Control
  "sourceControl.openPanelByDefault": live(OpenPanelByDefaultRow),
  "sourceControl.gitBinaryPath": live(GitBinaryPathRow),
  "sourceControl.jjBinaryPath": live(JjBinaryPathRow),
  "sourceControl.fetchInterval": live(FetchIntervalRow),
  "sourceControl.fetchPrune": live(FetchPruneRow),
  "sourceControl.remoteProtocol": live(RemoteProtocolRow),
  "sourceControl.defaultCommitAction": live(DefaultCommitActionRow),
  "sourceControl.defaultBranchPushPolicy": live(DefaultBranchPushPolicyRow),
  "sourceControl.branchPrefix": live(BranchPrefixRow),
  "sourceControl.autoNameWorktreeBranches": live(AutoNameWorktreeBranchesRow),
  "sourceControl.worktreeSubmodules": live(WorktreeSubmodulesRow),
  "sourceControl.worktreesDirectory": live(WorktreesDirectoryRow),
  "sourceControl.worktreeStorage": live(WorktreeStorageRow),
  "sourceControl.rebuildDependencies": live(RebuildDependenciesRow),
  "sourceControl.buildFilesLimit": live(BuildFilesLimitRow),
  "sourceControl.autoCleanupWorktrees": live(AutoCleanupWorktreesRow),
  "sourceControl.autoCleanupWorktreesDeleteBranch": live(AutoCleanupWorktreesDeleteBranchRow),
  "sourceControl.reviewModel": live(ReviewModelRow),
  "sourceControl.pullRequestAutoFixDefault": live(PullRequestAutoFixDefaultRow),
  "sourceControl.pullRequestAutoFixMaxRounds": live(PullRequestAutoFixMaxRoundsRow),
  "sourceControl.removeAgentCreditsOnMerge": live(RemoveAgentCreditsOnMergeRow),
  "sourceControl.agentGitCommits": live(AgentGitCommitsRow),
  "sourceControl.agentGitPush": live(AgentGitPushRow),
  "sourceControl.agentGitPullRequests": live(AgentGitPullRequestsRow),
  "sourceControl.agentGitForcePush": live(AgentGitForcePushRow),
  "sourceControl.agentGitTrailers": live(AgentGitTrailersRow),
  "sourceControl.writingStyle": live(WritingStyleRow),
  "sourceControl.followPrTemplates": live(FollowPrTemplatesRow),
  "sourceControl.writerModel": live(WriterModelRow),
  // Connections: the page owns their relay, network and pairing state and dialogs.
  "connections.connectDevice": LINK,
  "connections.agentAddress": LINK,
  "connections.connectAgent": LINK,
  "connections.threadlinesCommand": LINK,
  "connections.assistantAddress": LINK,
  "connections.addAssistant": LINK,
  "connections.sameNetwork": LINK,
  "connections.tailscale": LINK,
  "connections.oneTimeLink": LINK,
  // Devices
  "devices.enable": live(UseDevicesRow),
  "devices.agentAccess": live(AgentDeviceAccessRow),
  // Computer & Chrome
  "computer.enableWindows": live(InspectWindowsRow),
  "computer.enableWindowsInteraction": live(InteractWindowsRow),
  "computer.enableWindowsLaunch": live(WindowsLaunchRow),
  "computer.enableWindowsForeground": live(WindowsForegroundRow),
  "computer.windowsApprovals": live(WindowsApprovalsRow),
  "computer.macApprovals": live(MacApprovalsRow),
  "computer.chromeApprovals": live(ChromeApprovalsRow),
  "computer.enableMac": live(ControlMacAppsRow),
  "computer.enableChrome": live(ControlRealChromeRow),
  "computer.alwaysAllowed": LINK,
  "computer.blocked": LINK,
  // Providers › Suggestions
  "providers.claudeSuggestions": live(() => <ProviderSuggestionsRow driverKind="claudeAgent" />),
  "providers.codexSuggestions": live(() => <ProviderSuggestionsRow driverKind="codex" />),
  "providers.antigravitySuggestions": live(() => (
    <ProviderSuggestionsRow driverKind="antigravity" />
  )),
  "providers.piSuggestions": live(() => <ProviderSuggestionsRow driverKind="pi" />),
  "providers.museSuggestions": live(() => <ProviderSuggestionsRow driverKind="muse" />),
  "providers.fxSuggestions": live(() => <ProviderSuggestionsRow driverKind="fx" />),
  "providers.acpRegistrySuggestions": live(() => (
    <ProviderSuggestionsRow driverKind="acpRegistry" />
  )),
  "providers.codexMeteredSuggestions": live(() => (
    <ProviderSuggestionsRow driverKind="codexMetered" />
  )),
  "providers.opencodeMeteredSuggestions": live(() => (
    <ProviderSuggestionsRow driverKind="opencodeMetered" />
  )),
  "providers.opencodeSuggestions": live(() => <ProviderSuggestionsRow driverKind="opencode" />),
} as const satisfies { readonly [Id in SettingsRowPlaceId]: SettingsRowEntry };
