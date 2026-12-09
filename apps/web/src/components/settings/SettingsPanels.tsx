import {
  ArchiveIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  HeartIcon,
  LoaderIcon,
  PlusIcon,
  RefreshCwIcon,
  StarIcon,
  Trash2Icon,
} from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "@tanstack/react-router";
import { formatTokens, formatUsd } from "@threadlines/shared/usageFormat";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ACP_REGISTRY_DRIVER_KIND,
  AUTO_ARCHIVE_INACTIVE_THREADS_DAY_OPTIONS,
  type AutoArchiveInactiveThreadsDays,
  BrowserSearchEngine,
  defaultInstanceIdForDriver,
  type DesktopUpdateChannel,
  type EnvironmentId,
  type OrchestrationEstimateThreadStorageResult,
  type OrchestrationMeasureDeletedThreadRecoveryResult,
  ProviderDriverKind,
  type ProviderInstanceConfig,
  type ProviderInstanceId,
  THEME_GLASS_LEVEL_DEFAULT,
  type ThreadId,
  type UsageWindowDays,
} from "@threadlines/contracts";
import { scopeThreadRef } from "@threadlines/client-runtime";
import { findWorktreeBlockingThreads } from "@threadlines/shared/worktreeUsage";
import { themeGlassLevel } from "@threadlines/shared/themeGlassLevel";
import {
  agentInvitesChoice,
  agentThreadsMode,
  agentThreadsShareWorktrees,
} from "@threadlines/shared/serverSettings";
import {
  FOLLOW_UP_DELIVERY_LABELS,
  OPEN_LINKS_IN_LABELS,
  placeById,
  TIMESTAMP_FORMAT_LABELS,
} from "@threadlines/shared/appPlaces";
import { DEFAULT_UNIFIED_SETTINGS } from "@threadlines/contracts/settings";
import {
  PROVIDER_ACCOUNT_DRIVER_KINDS,
  supportsProviderAccounts,
} from "@threadlines/shared/providerAccounts";
import * as Duration from "effect/Duration";
import * as Equal from "effect/Equal";
import { placeIdFromArrivalHash } from "../../appPlaceLinks";
import { APP_VERSION } from "../../branding";
import { getDesktopUpdateButtonTooltip } from "../../components/desktopUpdate.logic";
import {
  canViewProviderRateLimitResetCredits,
  useProviderRateLimitResetCredit,
} from "../ProviderRateLimitResetCredit";
import { isElectron } from "../../env";
import { useDesktopUpdateAction } from "../../hooks/useDesktopUpdateAction";
import {
  chooseTheme,
  rememberSystemPair,
  useSystemPair,
  useThemeChoice,
} from "../../theme/themeStore";
import { PushAlertsSettingsSection } from "../../pushAlerts/PushAlertsSettings";
import { updateSettingsAndPersist, useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { useThreadActions } from "../../hooks/useThreadActions";
import { readEnvironmentApi } from "../../environmentApi";
import { setDesktopUpdateStateQueryData } from "../../lib/desktopUpdateReactQuery";
import { openExternalUrl } from "../../lib/externalLinks";
import {
  deriveUsageWindow,
  usageSummaryQueryOptions,
  useUsageEnvironmentTargets,
} from "../../lib/usageReactQuery";
import {
  resolveAppModelSelectionState,
  resolveTextGenerationBackupModelSelectionState,
} from "../../modelSelection";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import { useShallow } from "zustand/react/shallow";
import {
  selectBootstrapCompleteForActiveEnvironment,
  selectProjectsAcrossEnvironments,
  selectSidebarThreadSummaryByRef,
  selectSidebarThreadsAcrossEnvironments,
  selectThreadsForEnvironment,
  useStore,
} from "../../store";
import {
  gitRemoveWorktreeMutationOptions,
  invalidateGitQueries,
  runGitMutation,
} from "../../lib/gitReactQuery";
import {
  refreshArchivedThreadsForEnvironment,
  useArchivedThreadSnapshots,
} from "../../lib/archivedThreadsState";
import { formatRelativeTime } from "../../timestampFormat";
import {
  groupAutoArchiveCandidatesByProject,
  resolveAutoArchivePreviewDays,
  selectAutoArchiveCandidates,
  type AutoArchiveProjectGroup,
} from "../../threadAutoArchive";
import { Button } from "../ui/button";
import { openReportProblemDialog } from "../ReportProblemDialog";
import { openWhatsNewDialog } from "../WhatsNewDialog";
import {
  recordGitHubStarEvent,
  THREADLINES_GITHUB_URL,
  THREADLINES_SPONSOR_URL,
  useEnsureGitHubStarStatus,
  useGitHubStarSurfaceState,
} from "../../lib/githubStar";
import {
  formatStarLoginTooltip,
  STAR_BUTTON_LABEL,
  starRepositoryWithFeedback,
} from "../../lib/githubStarActions";
import { DraftInput } from "../ui/draft-input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { failureNotice, stackedThreadToast, toastManager } from "../ui/toast";
import { Menu, MenuItem, MenuPopup, MenuSeparator, MenuTrigger } from "../ui/menu";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { AddProviderInstanceDialog } from "./AddProviderInstanceDialog";
import { KeepAwakeForScheduledTasksRow, RunInBackgroundRow } from "./DesktopBackgroundRows";
import {
  BROWSER_PAGE_SIZE_PRESETS,
  RESPONSIVE_PAGE_SIZE_ID,
  RESPONSIVE_PAGE_SIZE_LABEL,
  RESPONSIVE_VIEWPORT,
  fixedPageSize,
  formatPageDimensions,
  pageSizeChoiceId,
  pageSizeName,
  viewportForPageSizeChoice,
} from "../browser/pageSizes";
import { PageSizeLabel } from "../browser/PageSizeLabel";
import { SearchEngineLabel } from "../browser/SearchEngineLabel";
import {
  SettingsSurfaceContext,
  ShownPlace,
  type SettingsRowPlaceId,
} from "./settingsPlaceAvailability";
import { ArchivedBulkDeleteDialog } from "./ArchivedBulkDeleteDialog";
import {
  type ArchivedThreadItem,
  type ArchivedThreadProject,
  ArchivedThreadsSection,
} from "./ArchivedThreadsSection";
import {
  ProviderInstanceCard,
  type ProviderAddAccountControls,
  type ProviderDetailsSection,
} from "./ProviderInstanceCard";
import {
  isSuggestionDriverKind,
  SUGGESTION_PLACE_DRIVER,
  SUGGESTIONS_SECTION_PLACE,
  type SuggestionDriverKind,
} from "./ProviderSuggestionsSection";
import { addAccountMenuLabel, isThreadlinesAccountFolder } from "./providerAccounts.logic";
import { formatProviderInstanceName } from "../../providerInstances";
import { isRetiredProviderDriver } from "../../retiredProviders";
import { getDriverOption } from "./providerDriverMeta";
import { ProviderGroupHeading } from "./ProviderGroupHeading";
import { communityAgentErrorText } from "./communityAgents";
import { CommunityAgentsSection } from "./CommunityAgentsSection";
import { isLoopbackHostname } from "../../environments/primary/target";
import { thisComputerLabel } from "./agentStatus";
import {
  buildProviderEnablementPatch,
  deriveMaintainedProviderRows,
  groupProviderRows,
  type HeldProviderRows,
  holdProviderRow,
  isProviderRowEnabled,
  pruneHeldProviderRows,
} from "./providerEnablement";
import { useProviderUpdateRunner } from "./useProviderUpdateRunner";
import { usePrimaryEnvironmentDescriptor } from "../../environments/primary/context";
import {
  ARCHIVED_THREAD_DELETE_AGE_OPTIONS,
  type ArchivedThreadDeleteAgeDays,
  aggregateArchivedStorageEstimates,
  buildProviderInstanceUpdatePatch,
  buildRestoreDefaultsConfirmationMessage,
  compareArchivedThreadsNewestFirst,
  deriveRetiredProviderSettingsRows,
  formatArchivedBulkDeleteRecoverySummary,
  formatArchivedDeleteRowStatus,
  formatArchivedThreadDeleteAgeLabel,
  formatAutoArchiveCandidateSummary,
  formatAutoArchiveDaysLabel,
  formatDiagnosticsDescription,
  formatThreadCount,
  isArchiveChangedRefusalError,
  isArchivedThreadOlderThan,
  parseArchivedThreadDeleteAgeDays,
  parseAutoArchiveDays,
  type ProviderSettingsRow,
} from "./SettingsPanels.logic";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { DictationSettings } from "./DictationSettings";
import {
  SettingResetButton,
  SettingsGroup,
  SettingsPageContainer,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import { useServerObservability, useServerProviders } from "../../rpc/serverState";
import { newCommandId } from "../../lib/utils";
import { roomsEnabledFor } from "../../hooks/useRoomsEnabled";

const INACTIVE_THREAD_ARCHIVE_COMMAND_DELAY_MS = 25;
const ARCHIVED_THREAD_DELETE_COMMAND_DELAY_MS = 25;
const DEFAULT_ARCHIVED_THREAD_DELETE_AGE_DAYS: ArchivedThreadDeleteAgeDays = 90;
/** A month reads as "recently" without being a single noisy week. */
const USAGE_SETTINGS_WINDOW_DAYS: UsageWindowDays = 30;

function waitForInactiveThreadArchiveCommandSlot(): Promise<void> {
  return new Promise((resolve) =>
    window.setTimeout(resolve, INACTIVE_THREAD_ARCHIVE_COMMAND_DELAY_MS),
  );
}

function waitForArchivedThreadDeleteCommandSlot(): Promise<void> {
  return new Promise((resolve) =>
    window.setTimeout(resolve, ARCHIVED_THREAD_DELETE_COMMAND_DELAY_MS),
  );
}

function withoutProviderInstanceKey<V>(
  record: Readonly<Record<ProviderInstanceId, V>> | undefined,
  key: ProviderInstanceId,
): Record<ProviderInstanceId, V> {
  const next = { ...record } as Record<ProviderInstanceId, V>;
  delete next[key];
  return next;
}

function withoutProviderInstanceFavorites(
  favorites: ReadonlyArray<{ readonly provider: ProviderInstanceId; readonly model: string }>,
  instanceId: ProviderInstanceId,
) {
  return favorites.filter((favorite) => favorite.provider !== instanceId);
}

function ProviderLastChecked({ lastCheckedAt }: { lastCheckedAt: string | null }) {
  const nowMs = useRelativeTimeTick();
  const lastCheckedRelative = lastCheckedAt ? formatRelativeTime(lastCheckedAt, nowMs) : null;

  if (!lastCheckedRelative) {
    return null;
  }

  return (
    <span className="me-1 text-[11.5px] text-muted-foreground">
      {lastCheckedRelative.suffix ? (
        <>
          Checked <span className="font-mono tabular-nums">{lastCheckedRelative.value}</span>{" "}
          {lastCheckedRelative.suffix}
        </>
      ) : (
        <>Checked {lastCheckedRelative.value}</>
      )}
    </span>
  );
}

function AboutVersionTitle() {
  return (
    <span className="inline-flex items-center gap-2">
      <span>{placeById("general.version").title}</span>
      <code className="text-[11px] font-medium text-muted-foreground">{APP_VERSION}</code>
    </span>
  );
}

/** Opens "What's new" from the Version row, on every kind of device. */
function WhatsNewLink() {
  return (
    <button
      type="button"
      className="font-medium text-foreground underline-offset-2 hover:underline focus-ring"
      onClick={openWhatsNewDialog}
      data-testid="settings-whats-new"
    >
      See what's new
    </button>
  );
}

/** The app's version, with the desktop app's update button where it has one. */
export function VersionRow() {
  return isElectron ? (
    <DesktopVersionRow />
  ) : (
    <SettingsRow
      place="general.version"
      title={<AboutVersionTitle />}
      description={
        <>
          Current version of the application. <WhatsNewLink />
        </>
      }
    />
  );
}

function DesktopVersionRow() {
  const {
    state: updateState,
    kind: updateAction,
    disabled: updateButtonDisabled,
    run: runUpdateAction,
  } = useDesktopUpdateAction();

  const buttonTooltip = updateState ? getDesktopUpdateButtonTooltip(updateState) : null;

  const actionLabel: Record<string, string> = { download: "Download", install: "Install" };
  const statusLabel: Record<string, string> = {
    checking: "Checking…",
    downloading: "Downloading…",
    "up-to-date": "Up to Date",
  };
  const buttonLabel =
    actionLabel[updateAction] ?? statusLabel[updateState?.status ?? ""] ?? "Check for Updates";
  const description = (
    <>
      {updateAction === "download" || updateAction === "install"
        ? "Update available."
        : "Current version of the application."}{" "}
      <WhatsNewLink />
    </>
  );

  return (
    <SettingsRow
      place="general.version"
      title={<AboutVersionTitle />}
      description={description}
      control={
        <Tooltip>
          <TooltipTrigger
            render={
              <Button
                size="xs"
                variant={updateAction === "install" ? "default" : "outline"}
                disabled={updateButtonDisabled}
                onClick={runUpdateAction}
              >
                {buttonLabel}
              </Button>
            }
          />
          {buttonTooltip ? <TooltipPopup>{buttonTooltip}</TooltipPopup> : null}
        </Tooltip>
      }
    />
  );
}

/** The desktop app's update track: full releases, or a build every day. */
export function UpdateTrackRow() {
  const queryClient = useQueryClient();
  const [isChangingUpdateChannel, setIsChangingUpdateChannel] = useState(false);
  const { state: updateState } = useDesktopUpdateAction();
  const selectedUpdateChannel = updateState?.channel ?? "latest";

  const handleUpdateChannelChange = useCallback(
    (channel: DesktopUpdateChannel) => {
      const bridge = window.desktopBridge;
      if (
        !bridge ||
        typeof bridge.setUpdateChannel !== "function" ||
        channel === selectedUpdateChannel
      ) {
        return;
      }

      setIsChangingUpdateChannel(true);
      void bridge
        .setUpdateChannel(channel)
        .then((state) => {
          setDesktopUpdateStateQueryData(queryClient, state);
        })
        .catch((error: unknown) => {
          toastManager.add(
            failureNotice({
              title: "Couldn't change the update track",
              error,
            }),
          );
        })
        .finally(() => {
          setIsChangingUpdateChannel(false);
        });
    },
    [queryClient, selectedUpdateChannel],
  );

  return (
    <SettingsRow
      place="general.updateTrack"
      control={
        <Select
          value={selectedUpdateChannel}
          onValueChange={(value) => {
            handleUpdateChannelChange(value as DesktopUpdateChannel);
          }}
        >
          <SelectTrigger
            className="w-full sm:w-40"
            aria-label="Update track"
            disabled={isChangingUpdateChannel}
          >
            <SelectValue>{selectedUpdateChannel === "nightly" ? "Nightly" : "Stable"}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="latest">Stable</SelectItem>
            <SelectItem value="nightly">Nightly</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function useSettingsRestore(onRestored?: () => void) {
  const themeChoice = useThemeChoice();
  const systemPair = useSystemPair();
  // Plain System, with no light and dark themes of the user's for it.
  const themeIsDefault =
    themeChoice.kind === "builtin" && themeChoice.id === "system" && systemPair === null;
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const glassLevel = themeGlassLevel(settings);

  const isGitWritingModelDirty = !Equal.equals(
    settings.textGenerationModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection ?? null,
  );
  const isGitWritingBackupModelDirty = !Equal.equals(
    settings.textGenerationBackupModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.textGenerationBackupModelSelection ?? null,
  );
  const writingStyle = settings.sourceControlWritingStyle;
  const defaultWritingStyle = DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle;
  const isSourceControlWritingStyleDirty =
    writingStyle.mode !== defaultWritingStyle.mode ||
    writingStyle.customInstructions !== defaultWritingStyle.customInstructions ||
    writingStyle.followPrTemplates !== defaultWritingStyle.followPrTemplates;
  const isSourceControlWriterModelDirty = !Equal.equals(
    settings.sourceControlWriterModelSelection ?? null,
    DEFAULT_UNIFIED_SETTINGS.sourceControlWriterModelSelection ?? null,
  );

  const changedSettingLabels = useMemo(
    () => [
      ...(!themeIsDefault ? ["Theme"] : []),
      ...(glassLevel !== THEME_GLASS_LEVEL_DEFAULT ? ["Glass"] : []),
      ...(settings.themeMotion !== DEFAULT_UNIFIED_SETTINGS.themeMotion ? ["Motion"] : []),
      ...(settings.themeSameEverywhere !== DEFAULT_UNIFIED_SETTINGS.themeSameEverywhere
        ? ["Same theme on all my devices"]
        : []),
      ...(settings.timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat
        ? ["Time format"]
        : []),
      ...(settings.sidebarThreadPreviewCount !== DEFAULT_UNIFIED_SETTINGS.sidebarThreadPreviewCount
        ? ["Visible threads"]
        : []),
      ...(settings.diffRenderMode !== DEFAULT_UNIFIED_SETTINGS.diffRenderMode
        ? ["Diff layout"]
        : []),
      ...(settings.diffWordWrap !== DEFAULT_UNIFIED_SETTINGS.diffWordWrap
        ? ["Wrap diff lines"]
        : []),
      ...(settings.diffIgnoreWhitespace !== DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace
        ? ["Diff whitespace changes"]
        : []),
      ...(settings.diffChangesOnly !== DEFAULT_UNIFIED_SETTINGS.diffChangesOnly
        ? ["Diff changes-only view"]
        : []),
      ...(settings.chatChangedFilesDefaultExpanded !==
      DEFAULT_UNIFIED_SETTINGS.chatChangedFilesDefaultExpanded
        ? ["Changed files in chat"]
        : []),
      ...(settings.alertSound !== DEFAULT_UNIFIED_SETTINGS.alertSound ? ["Play a sound"] : []),
      ...(settings.autoOpenAgentsPanel !== DEFAULT_UNIFIED_SETTINGS.autoOpenAgentsPanel
        ? ["Agents panel"]
        : []),
      ...(settings.autoArchiveInactiveThreadsDays !==
      DEFAULT_UNIFIED_SETTINGS.autoArchiveInactiveThreadsDays
        ? ["Auto-archive inactive threads"]
        : []),
      ...(settings.enableAssistantStreaming !== DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming
        ? ["Stream replies"]
        : []),
      ...(settings.preventSleepDuringActiveTurns !==
      DEFAULT_UNIFIED_SETTINGS.preventSleepDuringActiveTurns
        ? ["Keep awake during turns"]
        : []),
      ...(settings.usageAnalyticsEnabled !== DEFAULT_UNIFIED_SETTINGS.usageAnalyticsEnabled
        ? ["Usage analytics"]
        : []),
      ...(Duration.toMillis(settings.automaticGitFetchInterval) !==
      Duration.toMillis(DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval)
        ? ["Automatic Git fetch interval"]
        : []),
      ...(settings.sourceControlPanelDefaultOpen !==
      DEFAULT_UNIFIED_SETTINGS.sourceControlPanelDefaultOpen
        ? ["Source control panel default"]
        : []),
      ...(settings.defaultThreadEnvMode !== DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode
        ? ["Start in"]
        : []),
      ...(settings.newWorktreeBase.from !== DEFAULT_UNIFIED_SETTINGS.newWorktreeBase.from
        ? ["New worktrees from"]
        : []),
      ...(settings.addProjectBaseDirectory !== DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory
        ? ["Add project base directory"]
        : []),
      ...(settings.confirmThreadArchive !== DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive
        ? ["Confirm archive"]
        : []),
      ...(settings.confirmThreadDelete !== DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete
        ? ["Confirm delete"]
        : []),
      ...(settings.wrapUpIdleThreads !== DEFAULT_UNIFIED_SETTINGS.wrapUpIdleThreads
        ? ["Wrap up idle threads"]
        : []),
      ...(settings.generalChatsPlacement !== DEFAULT_UNIFIED_SETTINGS.generalChatsPlacement
        ? [placeById("threads.generalChats").title]
        : []),
      ...(settings.wrapUpThreadsOnPullRequestSettled !==
      DEFAULT_UNIFIED_SETTINGS.wrapUpThreadsOnPullRequestSettled
        ? ["Wrap up merged threads"]
        : []),
      ...(settings.newThreadModelSelection !== null ? ["New thread agent"] : []),
      ...(settings.newThreadRoomAgents.length > 0 ? ["New thread room"] : []),
      ...(settings.newThreadInteractionMode !== DEFAULT_UNIFIED_SETTINGS.newThreadInteractionMode
        ? ["Build or Plan"]
        : []),
      ...(settings.newThreadRuntimeMode !== DEFAULT_UNIFIED_SETTINGS.newThreadRuntimeMode
        ? ["New thread access"]
        : []),
      ...(settings.openLinksIn !== DEFAULT_UNIFIED_SETTINGS.openLinksIn ? ["Open links in"] : []),
      ...(settings.browserNewTabSize !== null ? ["Browser page size"] : []),
      ...(settings.browserSearchEngine !== DEFAULT_UNIFIED_SETTINGS.browserSearchEngine
        ? ["Browser search engine"]
        : []),
      ...(settings.terminalFontSize !== DEFAULT_UNIFIED_SETTINGS.terminalFontSize
        ? ["Terminal text size"]
        : []),
      ...(settings.terminalScreenReaderMode !== DEFAULT_UNIFIED_SETTINGS.terminalScreenReaderMode
        ? ["Terminal screen reader support"]
        : []),
      ...(settings.agentBrowserSitePolicy !== DEFAULT_UNIFIED_SETTINGS.agentBrowserSitePolicy
        ? ["Sites agents can visit"]
        : []),
      ...(!roomsEnabledFor(settings) ? [placeById("threads.enableRooms").title] : []),
      ...(settings.enableAgentPages === false ? [placeById("threads.agentPages").title] : []),
      ...(settings.enableClaudeArtifacts === true ? ["Claude artifacts"] : []),
      ...(settings.claudeWorkflowSize !== DEFAULT_UNIFIED_SETTINGS.claudeWorkflowSize
        ? ["Claude workflow size"]
        : []),
      ...(settings.enableClaudeCodeMode === true
        ? [placeById("threads.claudeCodeMode").title]
        : []),
      ...(settings.claudeSuggestions !== DEFAULT_UNIFIED_SETTINGS.claudeSuggestions
        ? [placeById("providers.claudeSuggestions").title]
        : []),
      ...(settings.codexSuggestions !== DEFAULT_UNIFIED_SETTINGS.codexSuggestions
        ? [placeById("providers.codexSuggestions").title]
        : []),
      ...(settings.antigravitySuggestions !== DEFAULT_UNIFIED_SETTINGS.antigravitySuggestions
        ? [placeById("providers.antigravitySuggestions").title]
        : []),
      ...(settings.opencodeSuggestions !== DEFAULT_UNIFIED_SETTINGS.opencodeSuggestions
        ? [placeById("providers.opencodeSuggestions").title]
        : []),
      ...(settings.continueAfterUsageLimits !== DEFAULT_UNIFIED_SETTINGS.continueAfterUsageLimits
        ? ["Continue after usage limits"]
        : []),
      ...(settings.continueAfterRestart !== DEFAULT_UNIFIED_SETTINGS.continueAfterRestart
        ? [placeById("threads.continueAfterRestart").title]
        : []),
      ...(settings.enableCommandRequests === false
        ? [placeById("threads.commandRequests").title]
        : []),
      ...(settings.startAgentsWhileTyping === false
        ? [placeById("threads.startWhileTyping").title]
        : []),
      ...(agentInvitesChoice(settings) !== "ask" ? [placeById("threads.agentInvites").title] : []),
      ...(agentThreadsMode(settings) !== "ask" ? [placeById("threads.agentThreads").title] : []),
      ...(agentThreadsShareWorktrees(settings)
        ? [placeById("threads.agentThreadsShareWorktrees").title]
        : []),
      ...(settings.wrapUpChildThreadsOnFinish !==
      DEFAULT_UNIFIED_SETTINGS.wrapUpChildThreadsOnFinish
        ? ["Wrap up finished child threads"]
        : []),
      ...(isGitWritingModelDirty ? ["Writing model"] : []),
      ...(isGitWritingBackupModelDirty ? ["Backup writing model"] : []),
      ...(isSourceControlWritingStyleDirty ? ["Source control writing style"] : []),
      ...(isSourceControlWriterModelDirty ? ["Source control writer model"] : []),
    ],
    [
      isGitWritingBackupModelDirty,
      isGitWritingModelDirty,
      isSourceControlWriterModelDirty,
      isSourceControlWritingStyleDirty,
      settings.alertSound,
      settings.autoArchiveInactiveThreadsDays,
      settings.autoOpenAgentsPanel,
      settings.chatChangedFilesDefaultExpanded,
      settings.confirmThreadArchive,
      settings.confirmThreadDelete,
      settings.wrapUpIdleThreads,
      settings.generalChatsPlacement,
      settings.wrapUpThreadsOnPullRequestSettled,
      settings.newThreadModelSelection,
      settings.newThreadRoomAgents,
      settings.newThreadInteractionMode,
      settings.newThreadRuntimeMode,
      settings.enableRooms,
      settings.enableAgentPages,
      settings.enableClaudeArtifacts,
      settings.claudeWorkflowSize,
      settings.enableClaudeCodeMode,
      settings.claudeSuggestions,
      settings.codexSuggestions,
      settings.antigravitySuggestions,
      settings.opencodeSuggestions,
      settings.continueAfterUsageLimits,
      settings.continueAfterRestart,
      settings.enableCommandRequests,
      settings.startAgentsWhileTyping,
      settings.agentInvites,
      settings.agentThreads,
      settings.agentThreadsShareWorktrees,
      settings.wrapUpChildThreadsOnFinish,
      settings.addProjectBaseDirectory,
      settings.openLinksIn,
      settings.browserNewTabSize,
      settings.browserSearchEngine,
      settings.terminalFontSize,
      settings.terminalScreenReaderMode,
      settings.agentBrowserSitePolicy,
      settings.defaultThreadEnvMode,
      settings.newWorktreeBase.from,
      settings.diffChangesOnly,
      settings.diffIgnoreWhitespace,
      settings.diffRenderMode,
      settings.diffWordWrap,
      settings.automaticGitFetchInterval,
      settings.enableAssistantStreaming,
      settings.preventSleepDuringActiveTurns,
      settings.sourceControlPanelDefaultOpen,
      settings.usageAnalyticsEnabled,
      settings.sidebarThreadPreviewCount,
      glassLevel,
      settings.themeMotion,
      settings.themeSameEverywhere,
      settings.timestampFormat,
      themeIsDefault,
    ],
  );

  const restoreDefaults = useCallback(async () => {
    if (changedSettingLabels.length === 0) return;
    const api = readLocalApi();
    const confirmed = await (api ?? ensureLocalApi()).dialogs.confirm(
      buildRestoreDefaultsConfirmationMessage({ changedSettingLabels, settings }),
    );
    if (!confirmed) return;

    rememberSystemPair(null);
    chooseTheme({ kind: "builtin", id: "system" });
    updateSettings({
      themeGlass: THEME_GLASS_LEVEL_DEFAULT,
      themeMotion: DEFAULT_UNIFIED_SETTINGS.themeMotion,
      themeSameEverywhere: DEFAULT_UNIFIED_SETTINGS.themeSameEverywhere,
      timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
      diffChangesOnly: DEFAULT_UNIFIED_SETTINGS.diffChangesOnly,
      diffRenderMode: DEFAULT_UNIFIED_SETTINGS.diffRenderMode,
      diffWordWrap: DEFAULT_UNIFIED_SETTINGS.diffWordWrap,
      diffIgnoreWhitespace: DEFAULT_UNIFIED_SETTINGS.diffIgnoreWhitespace,
      chatChangedFilesDefaultExpanded: DEFAULT_UNIFIED_SETTINGS.chatChangedFilesDefaultExpanded,
      alertSound: DEFAULT_UNIFIED_SETTINGS.alertSound,
      autoOpenAgentsPanel: DEFAULT_UNIFIED_SETTINGS.autoOpenAgentsPanel,
      sidebarThreadPreviewCount: DEFAULT_UNIFIED_SETTINGS.sidebarThreadPreviewCount,
      autoArchiveInactiveThreadsDays: DEFAULT_UNIFIED_SETTINGS.autoArchiveInactiveThreadsDays,
      enableAssistantStreaming: DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming,
      preventSleepDuringActiveTurns: DEFAULT_UNIFIED_SETTINGS.preventSleepDuringActiveTurns,
      usageAnalyticsEnabled: DEFAULT_UNIFIED_SETTINGS.usageAnalyticsEnabled,
      automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
      sourceControlPanelDefaultOpen: DEFAULT_UNIFIED_SETTINGS.sourceControlPanelDefaultOpen,
      defaultThreadEnvMode: DEFAULT_UNIFIED_SETTINGS.defaultThreadEnvMode,
      newWorktreeBase: DEFAULT_UNIFIED_SETTINGS.newWorktreeBase,
      addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
      confirmThreadArchive: DEFAULT_UNIFIED_SETTINGS.confirmThreadArchive,
      confirmThreadDelete: DEFAULT_UNIFIED_SETTINGS.confirmThreadDelete,
      wrapUpIdleThreads: DEFAULT_UNIFIED_SETTINGS.wrapUpIdleThreads,
      generalChatsPlacement: DEFAULT_UNIFIED_SETTINGS.generalChatsPlacement,
      wrapUpThreadsOnPullRequestSettled: DEFAULT_UNIFIED_SETTINGS.wrapUpThreadsOnPullRequestSettled,
      newThreadModelSelection: DEFAULT_UNIFIED_SETTINGS.newThreadModelSelection,
      newThreadRoomAgents: DEFAULT_UNIFIED_SETTINGS.newThreadRoomAgents,
      newThreadInteractionMode: DEFAULT_UNIFIED_SETTINGS.newThreadInteractionMode,
      newThreadRuntimeMode: DEFAULT_UNIFIED_SETTINGS.newThreadRuntimeMode,
      openLinksIn: DEFAULT_UNIFIED_SETTINGS.openLinksIn,
      browserNewTabSize: DEFAULT_UNIFIED_SETTINGS.browserNewTabSize,
      browserSearchEngine: DEFAULT_UNIFIED_SETTINGS.browserSearchEngine,
      terminalFontSize: DEFAULT_UNIFIED_SETTINGS.terminalFontSize,
      terminalScreenReaderMode: DEFAULT_UNIFIED_SETTINGS.terminalScreenReaderMode,
      agentBrowserSitePolicy: DEFAULT_UNIFIED_SETTINGS.agentBrowserSitePolicy,
      enableRooms: true,
      enableAgentPages: true,
      enableClaudeArtifacts: false,
      claudeWorkflowSize: DEFAULT_UNIFIED_SETTINGS.claudeWorkflowSize,
      enableClaudeCodeMode: false,
      claudeSuggestions: DEFAULT_UNIFIED_SETTINGS.claudeSuggestions,
      codexSuggestions: DEFAULT_UNIFIED_SETTINGS.codexSuggestions,
      antigravitySuggestions: DEFAULT_UNIFIED_SETTINGS.antigravitySuggestions,
      opencodeSuggestions: DEFAULT_UNIFIED_SETTINGS.opencodeSuggestions,
      continueAfterUsageLimits: DEFAULT_UNIFIED_SETTINGS.continueAfterUsageLimits,
      continueAfterRestart: DEFAULT_UNIFIED_SETTINGS.continueAfterRestart,
      enableCommandRequests: true,
      startAgentsWhileTyping: true,
      agentInvites: "ask",
      agentThreads: "ask",
      agentThreadsShareWorktrees: false,
      wrapUpChildThreadsOnFinish: DEFAULT_UNIFIED_SETTINGS.wrapUpChildThreadsOnFinish,
      textGenerationModelSelection: DEFAULT_UNIFIED_SETTINGS.textGenerationModelSelection,
      textGenerationBackupModelSelection:
        DEFAULT_UNIFIED_SETTINGS.textGenerationBackupModelSelection,
      sourceControlWritingStyle: DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle,
      sourceControlWriterModelSelection: DEFAULT_UNIFIED_SETTINGS.sourceControlWriterModelSelection,
    });
    onRestored?.();
  }, [changedSettingLabels, onRestored, settings, updateSettings]);

  return {
    changedSettingLabels,
    restoreDefaults,
  };
}

// Server-authoritative rows shared between the desktop General page and the
// phone surface's "This Computer" section. Each row reads and writes the
// unified settings store itself so both surfaces stay in sync by construction.
export function AssistantStreamingRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.streamReplies"
      resetAction={
        settings.enableAssistantStreaming !== DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming ? (
          <SettingResetButton
            label="stream replies"
            onClick={() =>
              updateSettings({
                enableAssistantStreaming: DEFAULT_UNIFIED_SETTINGS.enableAssistantStreaming,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.enableAssistantStreaming}
          onCheckedChange={(checked) =>
            updateSettings({ enableAssistantStreaming: Boolean(checked) })
          }
          aria-label="Stream agent responses"
        />
      }
    />
  );
}

export function PreventSleepRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.keepAwake"
      description="Stops the computer sleeping while an agent works. The screen still locks. macOS and Windows."
      resetAction={
        settings.preventSleepDuringActiveTurns !==
        DEFAULT_UNIFIED_SETTINGS.preventSleepDuringActiveTurns ? (
          <SettingResetButton
            label="keep awake during turns"
            onClick={() =>
              updateSettings({
                preventSleepDuringActiveTurns:
                  DEFAULT_UNIFIED_SETTINGS.preventSleepDuringActiveTurns,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.preventSleepDuringActiveTurns}
          onCheckedChange={(checked) =>
            updateSettings({ preventSleepDuringActiveTurns: Boolean(checked) })
          }
          aria-label="Prevent sleep during turns"
        />
      }
    />
  );
}

/** The terminal's text size on this device. */
export function TerminalTextSizeRow() {
  const terminalFontSize = useSettings((settings) => settings.terminalFontSize);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.terminalTextSize"
      resetAction={
        terminalFontSize !== DEFAULT_UNIFIED_SETTINGS.terminalFontSize ? (
          <SettingResetButton
            label="terminal text size"
            onClick={() =>
              updateSettings({ terminalFontSize: DEFAULT_UNIFIED_SETTINGS.terminalFontSize })
            }
          />
        ) : null
      }
      control={
        <NumberField
          value={terminalFontSize}
          min={9}
          max={24}
          step={1}
          size="sm"
          className="w-28"
          onValueChange={(value) => {
            if (value === null || !Number.isFinite(value)) return;
            updateSettings({ terminalFontSize: Math.min(24, Math.max(9, Math.round(value))) });
          }}
        >
          <NumberFieldGroup>
            <NumberFieldDecrement aria-label="Smaller terminal text" />
            <NumberFieldInput aria-label="Terminal text size in pixels" />
            <NumberFieldIncrement aria-label="Larger terminal text" />
          </NumberFieldGroup>
        </NumberField>
      }
    />
  );
}

/** Whether a screen reader can read what the terminal prints. */
export function TerminalScreenReaderRow() {
  const terminalScreenReaderMode = useSettings((settings) => settings.terminalScreenReaderMode);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.terminalScreenReader"
      resetAction={
        terminalScreenReaderMode !== DEFAULT_UNIFIED_SETTINGS.terminalScreenReaderMode ? (
          <SettingResetButton
            label="terminal screen reader support"
            onClick={() =>
              updateSettings({
                terminalScreenReaderMode: DEFAULT_UNIFIED_SETTINGS.terminalScreenReaderMode,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={terminalScreenReaderMode}
          onCheckedChange={(checked) =>
            updateSettings({ terminalScreenReaderMode: Boolean(checked) })
          }
          aria-label="Terminal screen reader support"
        />
      }
    />
  );
}

/**
 * Where a click on a link in a chat or terminal opens: the thread's built-in
 * browser or the computer's own. Kept on this computer, since only the
 * desktop app has a built-in browser.
 */
export function OpenLinksRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.openLinksIn"
      resetAction={
        settings.openLinksIn !== DEFAULT_UNIFIED_SETTINGS.openLinksIn ? (
          <SettingResetButton
            label="open links in"
            onClick={() => updateSettings({ openLinksIn: DEFAULT_UNIFIED_SETTINGS.openLinksIn })}
          />
        ) : null
      }
      control={
        <Select
          value={settings.openLinksIn}
          onValueChange={(value) => {
            if (value === "browser-panel" || value === "external") {
              updateSettings({ openLinksIn: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Open links in">
            <SelectValue>{OPEN_LINKS_IN_LABELS[settings.openLinksIn]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="browser-panel">{OPEN_LINKS_IN_LABELS["browser-panel"]}</SelectItem>
            <SelectItem value="external">{OPEN_LINKS_IN_LABELS.external}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

/**
 * Where the built-in browser's address bar searches when what was typed is
 * not an address. Kept on this computer with the browser.
 */
export function BrowserSearchEngineRow() {
  const searchEngine = useSettings((current) => current.browserSearchEngine);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.browserSearchEngine"
      resetAction={
        searchEngine !== DEFAULT_UNIFIED_SETTINGS.browserSearchEngine ? (
          <SettingResetButton
            label="browser search engine"
            onClick={() =>
              updateSettings({
                browserSearchEngine: DEFAULT_UNIFIED_SETTINGS.browserSearchEngine,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={searchEngine}
          onValueChange={(value) => {
            const engine = BrowserSearchEngine.literals.find((candidate) => candidate === value);
            if (engine !== undefined) updateSettings({ browserSearchEngine: engine });
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Browser search engine">
            <SelectValue>
              <SearchEngineLabel engine={searchEngine} />
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {BrowserSearchEngine.literals.map((engine) => (
              <SelectItem key={engine} value={engine}>
                <SearchEngineLabel engine={engine} />
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/**
 * The size new tabs in the built-in browser open at. Kept on this computer
 * with the browser; the browser's size menu sets it too, including to a size
 * typed by hand, which shows here by its dimensions.
 */
export function BrowserPageSizeRow() {
  const newTabSize = useSettings((current) => current.browserNewTabSize);
  const { updateSettings } = useUpdateSettings();
  const viewport = newTabSize ?? RESPONSIVE_VIEWPORT;
  const choiceId = pageSizeChoiceId(viewport);
  return (
    <SettingsRow
      place="general.browserPageSize"
      resetAction={
        newTabSize !== null ? (
          <SettingResetButton
            label="browser page size"
            onClick={() => updateSettings({ browserNewTabSize: null })}
          />
        ) : null
      }
      control={
        <Select
          value={choiceId ?? "custom"}
          onValueChange={(value) => {
            const next = typeof value === "string" ? viewportForPageSizeChoice(value) : null;
            if (next !== null) updateSettings({ browserNewTabSize: fixedPageSize(next) });
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Browser page size">
            <SelectValue>{pageSizeName(viewport)}</SelectValue>
          </SelectTrigger>
          <SelectPopup
            align="end"
            alignItemWithTrigger={false}
            className="[&_[data-slot=select-item-text]]:flex-1"
          >
            <SelectItem value={RESPONSIVE_PAGE_SIZE_ID}>
              <PageSizeLabel
                label={RESPONSIVE_PAGE_SIZE_LABEL}
                detail="Fills the panel"
                mono={false}
              />
            </SelectItem>
            {choiceId === null && newTabSize !== null ? (
              <SelectItem value="custom">
                <PageSizeLabel
                  label="Custom"
                  detail={formatPageDimensions(newTabSize.width, newTabSize.height)}
                />
              </SelectItem>
            ) : null}
            {BROWSER_PAGE_SIZE_PRESETS.map((size) => (
              <SelectItem key={size.id} value={size.id}>
                <PageSizeLabel
                  label={size.label}
                  detail={formatPageDimensions(size.width, size.height)}
                />
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

/**
 * Where agents may take the built-in browser without asking. Kept on this
 * computer with the browser it governs; each project can choose otherwise from
 * the browser's own menu.
 */
export function AgentBrowserSitesRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.sitesAgentsCanVisit"
      description="Local addresses always open. Other sites can ask you first or open freely. Each project can change this in the browser menu."
      resetAction={
        settings.agentBrowserSitePolicy !== DEFAULT_UNIFIED_SETTINGS.agentBrowserSitePolicy ? (
          <SettingResetButton
            label="sites agents can visit"
            onClick={() =>
              updateSettings({
                agentBrowserSitePolicy: DEFAULT_UNIFIED_SETTINGS.agentBrowserSitePolicy,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={settings.agentBrowserSitePolicy}
          onValueChange={(value) => {
            if (value === "ask" || value === "any") {
              updateSettings({ agentBrowserSitePolicy: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Sites agents can visit">
            <SelectValue>
              {settings.agentBrowserSitePolicy === "any" ? "Any site" : "Ask first"}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="ask">Ask first</SelectItem>
            <SelectItem value="any">Any site</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

/**
 * Whether the built-in browser's projects share one profile, so a site signed
 * in to once is signed in everywhere, or each keep their own. Changing it
 * reopens open tabs in the other profile; neither profile loses anything.
 */
export function BrowserSignInsRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.browserSignIns"
      resetAction={
        settings.browserSignIns !== DEFAULT_UNIFIED_SETTINGS.browserSignIns ? (
          <SettingResetButton
            label="browser sign-ins"
            onClick={() =>
              updateSettings({ browserSignIns: DEFAULT_UNIFIED_SETTINGS.browserSignIns })
            }
          />
        ) : null
      }
      control={
        <Select
          value={settings.browserSignIns}
          onValueChange={(value) => {
            if (value === "shared" || value === "separate") {
              updateSettings({ browserSignIns: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Browser sign-ins">
            <SelectValue>
              {settings.browserSignIns === "shared" ? "Shared" : "Per project"}
            </SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="shared">Shared</SelectItem>
            <SelectItem value="separate">Per project</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function UsageAnalyticsRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.usageAnalytics"
      resetAction={
        settings.usageAnalyticsEnabled !== DEFAULT_UNIFIED_SETTINGS.usageAnalyticsEnabled ? (
          <SettingResetButton
            label="usage analytics"
            onClick={() =>
              updateSettings({
                usageAnalyticsEnabled: DEFAULT_UNIFIED_SETTINGS.usageAnalyticsEnabled,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={settings.usageAnalyticsEnabled}
          onCheckedChange={(checked) => updateSettings({ usageAnalyticsEnabled: Boolean(checked) })}
          aria-label="Share anonymous usage analytics"
        />
      }
    />
  );
}

/**
 * Clears the built-in browser's data for every project at once, plus the
 * profile all projects shared before each had its own. Desktop only, like the
 * browser itself. The desktop reloads open tabs, so none stays signed in.
 */
export function ClearBrowserDataRow() {
  const [isClearing, setIsClearing] = useState(false);

  const clearBrowserData = useCallback(async () => {
    const clearAll = window.desktopBridge?.previewClearAllBrowsingData;
    if (clearAll === undefined || isClearing) {
      return;
    }
    const confirmed = await ensureLocalApi().dialogs.confirm(
      [
        "Clear all browser data?",
        "You'll be signed out of every site in the built-in browser, in every project.",
      ].join("\n"),
    );
    if (!confirmed) {
      return;
    }
    setIsClearing(true);
    try {
      await clearAll();
      toastManager.add({ type: "success", title: "Browser data cleared" });
    } catch {
      toastManager.add(
        failureNotice({
          title: "Couldn't clear all browser data",
          reason: "Some projects may still be signed in. Try again.",
        }),
      );
    } finally {
      setIsClearing(false);
    }
  }, [isClearing]);

  return (
    <SettingsRow
      place="general.clearBrowserData"
      control={
        <Button
          type="button"
          variant="destructive-outline"
          size="sm"
          className="h-7 shrink-0 cursor-pointer gap-1.5 px-2.5"
          disabled={isClearing}
          onClick={() => void clearBrowserData()}
        >
          {isClearing ? (
            <LoaderIcon className="size-3.5 animate-spin" />
          ) : (
            <Trash2Icon className="size-3.5" />
          )}
          <span>{isClearing ? "Clearing" : "Clear data"}</span>
        </Button>
      }
    />
  );
}

/** A switch on one of the unified settings, with the reset beside its title. */
function UnifiedSwitchRow({
  place,
  setting,
  resetLabel,
  ariaLabel,
}: {
  readonly place: SettingsRowPlaceId;
  readonly setting:
    | "chatChangedFilesDefaultExpanded"
    | "autoOpenAgentsPanel"
    | "diffWordWrap"
    | "diffIgnoreWhitespace";
  readonly resetLabel: string;
  readonly ariaLabel: string;
}) {
  const value = useSettings((settings) => settings[setting]);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place={place}
      resetAction={
        value !== DEFAULT_UNIFIED_SETTINGS[setting] ? (
          <SettingResetButton
            label={resetLabel}
            onClick={() => updateSettings({ [setting]: DEFAULT_UNIFIED_SETTINGS[setting] })}
          />
        ) : null
      }
      control={
        <Switch
          checked={value}
          onCheckedChange={(checked) => updateSettings({ [setting]: Boolean(checked) })}
          aria-label={ariaLabel}
        />
      }
    />
  );
}

export function FollowUpDeliveryRow() {
  const followUpDelivery = useSettings((settings) => settings.followUpDelivery);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.followUpDelivery"
      resetAction={
        followUpDelivery !== DEFAULT_UNIFIED_SETTINGS.followUpDelivery ? (
          <SettingResetButton
            label="sending while an agent works"
            onClick={() =>
              updateSettings({
                followUpDelivery: DEFAULT_UNIFIED_SETTINGS.followUpDelivery,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={followUpDelivery}
          onValueChange={(value) => {
            if (value === "steer" || value === "queue") {
              updateSettings({ followUpDelivery: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-40" aria-label="Sending while an agent works">
            <SelectValue>{FOLLOW_UP_DELIVERY_LABELS[followUpDelivery]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="steer">{FOLLOW_UP_DELIVERY_LABELS.steer}</SelectItem>
            <SelectItem value="queue">{FOLLOW_UP_DELIVERY_LABELS.queue}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function TimeFormatRow() {
  const timestampFormat = useSettings((settings) => settings.timestampFormat);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="general.timeFormat"
      resetAction={
        timestampFormat !== DEFAULT_UNIFIED_SETTINGS.timestampFormat ? (
          <SettingResetButton
            label="time format"
            onClick={() =>
              updateSettings({
                timestampFormat: DEFAULT_UNIFIED_SETTINGS.timestampFormat,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          value={timestampFormat}
          onValueChange={(value) => {
            if (value === "locale" || value === "12-hour" || value === "24-hour") {
              updateSettings({ timestampFormat: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-40" aria-label="Timestamp format">
            <SelectValue>{TIMESTAMP_FORMAT_LABELS[timestampFormat]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            <SelectItem value="locale">{TIMESTAMP_FORMAT_LABELS.locale}</SelectItem>
            <SelectItem value="12-hour">{TIMESTAMP_FORMAT_LABELS["12-hour"]}</SelectItem>
            <SelectItem value="24-hour">{TIMESTAMP_FORMAT_LABELS["24-hour"]}</SelectItem>
          </SelectPopup>
        </Select>
      }
    />
  );
}

export const ChangedFilesInChatRow = () => (
  <UnifiedSwitchRow
    place="general.changedFilesInChat"
    setting="chatChangedFilesDefaultExpanded"
    resetLabel="changed files in chat"
    ariaLabel="Expand changed files tree in chat by default"
  />
);

export const AgentsPanelRow = () => (
  <UnifiedSwitchRow
    place="general.agentsPanel"
    setting="autoOpenAgentsPanel"
    resetLabel="agents panel"
    ariaLabel="Open the Agents panel when a thread starts subagents"
  />
);

export const WrapDiffLinesRow = () => (
  <UnifiedSwitchRow
    place="general.wrapDiffLines"
    setting="diffWordWrap"
    resetLabel="wrap diff lines"
    ariaLabel="Wrap diff lines by default"
  />
);

export const HideWhitespaceRow = () => (
  <UnifiedSwitchRow
    place="general.hideWhitespace"
    setting="diffIgnoreWhitespace"
    resetLabel="diff whitespace changes"
    ariaLabel="Hide whitespace changes by default"
  />
);

export function AddProjectStartsInRow() {
  const addProjectBaseDirectory = useSettings((settings) => settings.addProjectBaseDirectory);
  const { updateSettings } = useUpdateSettings();
  const primaryEnvironment = usePrimaryEnvironmentDescriptor();
  const [isPickingFolder, setIsPickingFolder] = useState(false);
  const isWindowsTarget = primaryEnvironment?.platform.os === "windows";
  const canPickFolder = typeof window !== "undefined" && window.desktopBridge !== undefined;

  const handleBrowse = async () => {
    if (!canPickFolder || isPickingFolder) {
      return;
    }
    const api = readLocalApi();
    if (!api) {
      return;
    }
    setIsPickingFolder(true);
    try {
      const trimmed = addProjectBaseDirectory.trim();
      const picked = await api.dialogs.pickFolder(
        trimmed.length > 0 ? { initialPath: trimmed } : undefined,
      );
      if (picked) {
        updateSettings({ addProjectBaseDirectory: picked });
      }
    } catch {
      // Ignore picker cancellations or errors.
    } finally {
      setIsPickingFolder(false);
    }
  };

  return (
    <SettingsRow
      place="general.addProjectStartsIn"
      resetAction={
        addProjectBaseDirectory !== DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory ? (
          <SettingResetButton
            label="add project base directory"
            onClick={() =>
              updateSettings({
                addProjectBaseDirectory: DEFAULT_UNIFIED_SETTINGS.addProjectBaseDirectory,
              })
            }
          />
        ) : null
      }
      control={
        <div className="flex w-full items-center gap-2 sm:w-72">
          <DraftInput
            className="min-w-0 flex-1"
            size="sm"
            value={addProjectBaseDirectory}
            onCommit={(next) => updateSettings({ addProjectBaseDirectory: next })}
            placeholder={isWindowsTarget ? "~\\" : "~/"}
            spellCheck={false}
            aria-label="Add project base directory"
          />
          {canPickFolder ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPickingFolder}
              onClick={() => {
                void handleBrowse();
              }}
            >
              Browse
            </Button>
          ) : null}
        </div>
      }
    />
  );
}

export function DiagnosticsRow() {
  const observability = useServerObservability();
  return (
    <SettingsRow
      place="general.diagnostics"
      description={formatDiagnosticsDescription({
        localTracingEnabled: observability?.localTracingEnabled ?? false,
        otlpTracesEnabled: observability?.otlpTracesEnabled ?? false,
        otlpTracesUrl: observability?.otlpTracesUrl,
        otlpMetricsEnabled: observability?.otlpMetricsEnabled ?? false,
        otlpMetricsUrl: observability?.otlpMetricsUrl,
      })}
      control={
        <Button render={<Link to="/settings/diagnostics" />} size="xs" variant="outline">
          View diagnostics
        </Button>
      }
    />
  );
}

/** Opens the "Report a problem" form. */
export function ReportProblemRow() {
  return (
    <SettingsRow
      place="general.reportProblem"
      control={
        <Button size="xs" variant="outline" onClick={openReportProblemDialog}>
          Report
        </Button>
      }
    />
  );
}

/** Links to Threadlines on GitHub to star (in one click when signed in) or sponsor. */
export function GitHubRepositoryRow() {
  const { starred, sponsoring, isOwner, login, environmentId } = useGitHubStarSurfaceState();
  const [starring, setStarring] = useState(false);

  useEnsureGitHubStarStatus({ enabled: isOwner, environmentId });

  const canStarInPlace = !starred && isOwner && login !== null;

  const handleStarClick = async () => {
    if (!login || starring) return;
    setStarring(true);
    try {
      await starRepositoryWithFeedback({ login, environmentId, placement: "settings" });
    } finally {
      setStarring(false);
    }
  };

  return (
    <SettingsRow
      place="general.github"
      control={
        <div className="flex flex-wrap items-center justify-end gap-2">
          {sponsoring ? (
            <Button
              render={
                <a href={THREADLINES_SPONSOR_URL} target="_blank" rel="noopener noreferrer" />
              }
              size="xs"
              variant="outline"
              className="gap-1.5"
              tooltip="Thank you for sponsoring Threadlines"
            >
              <HeartIcon aria-hidden="true" className="size-3 mx-0! fill-current" />
              Sponsoring
            </Button>
          ) : (
            <Button
              render={
                <a
                  href={THREADLINES_SPONSOR_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    void recordGitHubStarEvent(
                      { kind: "link_clicked", placement: "settings", target: "sponsor" },
                      environmentId,
                    );
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      void recordGitHubStarEvent(
                        { kind: "link_clicked", placement: "settings", target: "sponsor" },
                        environmentId,
                      );
                    }
                  }}
                />
              }
              size="xs"
              variant="outline"
              className="gap-1.5"
            >
              Sponsor
              <ExternalLinkIcon aria-hidden="true" className="size-3 mx-0!" />
            </Button>
          )}
          {starred ? (
            <Button
              render={<a href={THREADLINES_GITHUB_URL} target="_blank" rel="noopener noreferrer" />}
              size="xs"
              variant="outline"
              className="gap-1.5"
            >
              View on GitHub
              <ExternalLinkIcon aria-hidden="true" className="size-3 mx-0!" />
            </Button>
          ) : canStarInPlace ? (
            <Button
              size="xs"
              variant="outline"
              className="gap-1.5"
              disabled={starring}
              tooltip={formatStarLoginTooltip(login)}
              onClick={() => void handleStarClick()}
            >
              <StarIcon aria-hidden="true" className="size-3 mx-0!" />
              {starring ? "Starring…" : STAR_BUTTON_LABEL}
            </Button>
          ) : (
            <Button
              render={
                <a
                  href={THREADLINES_GITHUB_URL}
                  target="_blank"
                  rel="noopener noreferrer"
                  onClick={() => {
                    void recordGitHubStarEvent(
                      {
                        kind: "link_clicked",
                        placement: "settings",
                        target: "star",
                        fallback: false,
                      },
                      environmentId,
                    );
                  }}
                  onAuxClick={(event) => {
                    if (event.button === 1) {
                      void recordGitHubStarEvent(
                        {
                          kind: "link_clicked",
                          placement: "settings",
                          target: "star",
                          fallback: false,
                        },
                        environmentId,
                      );
                    }
                  }}
                />
              }
              size="xs"
              variant="outline"
              className="gap-1.5"
            >
              {STAR_BUTTON_LABEL}
              <ExternalLinkIcon aria-hidden="true" className="size-3 mx-0!" />
            </Button>
          )}
        </div>
      }
    />
  );
}

export function PhoneSettingsRow() {
  return (
    <SettingsRow
      place="general.phoneSettings"
      description={
        'Appearance, chat and thread-closing preferences are stored in this browser. Settings under "This Computer", and the Threads page\'s new-thread, Rooms and writing settings, apply to your paired computer.'
      }
    />
  );
}

/**
 * Settings › General: alerts, chat and diff display, the terminal, dictation,
 * this computer, privacy and version. Themes live on the Appearance page, how
 * threads start and end on the Threads page. On a phone, settings stored with the paired computer sit under
 * "This Computer"; the rest are stored in the phone's browser. Rows a surface
 * doesn't draw are left out through `ShownPlace`, which the settings search
 * asks too.
 */
export function GeneralSettingsPanel({ surface = "full" }: { surface?: "full" | "phone" }) {
  const isPhoneSurface = surface === "phone";
  return (
    <SettingsSurfaceContext.Provider value={surface}>
      <SettingsPageContainer>
        <SettingsPageHeader section="/settings/general" />
        <PushAlertsSettingsSection />
        <SettingsSection place="general.chatAndDiffs">
          {/* On a phone this one is the paired computer's: it sits under This Computer. */}
          {!isPhoneSurface ? <AssistantStreamingRow /> : null}
          <FollowUpDeliveryRow />
          <TimeFormatRow />
          <ChangedFilesInChatRow />
          <ShownPlace place="general.agentsPanel">
            <AgentsPanelRow />
          </ShownPlace>
          <WrapDiffLinesRow />
          <HideWhitespaceRow />
        </SettingsSection>

        <SettingsSection place="general.terminal">
          <TerminalTextSizeRow />
          <TerminalScreenReaderRow />
        </SettingsSection>

        <DictationSettings />

        <SettingsSection place="general.thisComputer">
          {isPhoneSurface ? <AssistantStreamingRow /> : null}
          <PreventSleepRow />
          <ShownPlace place="general.keepAwakeForScheduledTasks">
            <KeepAwakeForScheduledTasksRow />
          </ShownPlace>
          <ShownPlace place="general.runInBackground">
            <RunInBackgroundRow />
          </ShownPlace>
          <ShownPlace place="general.addProjectStartsIn">
            <AddProjectStartsInRow />
          </ShownPlace>
          {isPhoneSurface ? <UsageAnalyticsRow /> : null}
          <ShownPlace place="general.openLinksIn">
            <OpenLinksRow />
          </ShownPlace>
          <ShownPlace place="general.browserPageSize">
            <BrowserPageSizeRow />
          </ShownPlace>
          <ShownPlace place="general.browserSearchEngine">
            <BrowserSearchEngineRow />
          </ShownPlace>
          <ShownPlace place="general.sitesAgentsCanVisit">
            <AgentBrowserSitesRow />
          </ShownPlace>
          <ShownPlace place="general.browserSignIns">
            <BrowserSignInsRow />
          </ShownPlace>
          <ShownPlace place="general.clearBrowserData">
            <ClearBrowserDataRow />
          </ShownPlace>
        </SettingsSection>

        {/* A phone has no privacy rows here, so the section is only "About". */}
        <SettingsSection place="general.about" title={isPhoneSurface ? "About" : undefined}>
          <VersionRow />
          <ShownPlace place="general.updateTrack">
            <UpdateTrackRow />
          </ShownPlace>
          {!isPhoneSurface ? <UsageAnalyticsRow /> : null}
          <ShownPlace place="general.diagnostics">
            <DiagnosticsRow />
          </ShownPlace>
          <ReportProblemRow />
          <GitHubRepositoryRow />
          <ShownPlace place="general.phoneSettings">
            <PhoneSettingsRow />
          </ShownPlace>
        </SettingsSection>
      </SettingsPageContainer>
    </SettingsSurfaceContext.Provider>
  );
}

/**
 * The bridge from provider setup to what those providers have actually cost:
 * one flat, clickable line above the agent rows, named for its window so the
 * figures cannot be mistaken for all-time totals.
 */
function ProviderUsageLinkRow() {
  const targets = useUsageEnvironmentTargets();
  // The same scan the usage page reads, narrowed here rather than re-fetched.
  const usageQuery = useQuery(usageSummaryQueryOptions({ targets }));
  const scan = usageQuery.data ?? null;
  const merged = useMemo(
    () => (scan ? deriveUsageWindow(scan, USAGE_SETTINGS_WINDOW_DAYS).merged : null),
    [scan],
  );

  return (
    <Link
      className="group/usage-tile flex items-center gap-3 rounded-[inherit] px-3.5 py-2.5 transition-colors hover:bg-foreground/[0.03] focus-ring"
      data-testid="settings-usage-link"
      to="/usage"
    >
      <span className="shrink-0 text-[13.5px] font-medium text-foreground select-none">
        Last {USAGE_SETTINGS_WINDOW_DAYS} days
      </span>
      {/* One typeface AND one color: mixing brightness on a line of small
          mono type erodes the dim glyphs' anti-aliased bottom edge. */}
      {merged ? (
        <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-muted-foreground tabular-nums">
          {formatTokens(merged.totalTokens)} tokens · {formatUsd(merged.costUsd)} API-equivalent
        </span>
      ) : (
        <span className="min-w-0 flex-1 text-[12.5px] text-muted-foreground">
          Reading provider transcripts…
        </span>
      )}
      <span className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground transition-colors group-hover/usage-tile:text-foreground">
        View usage
        <ChevronRightIcon className="size-3.5" />
      </span>
    </Link>
  );
}

export function ProviderSettingsPanel({
  focusedInstanceId = null,
  showCommunityAgents = false,
}: {
  /**
   * The row to open on arrival, from the route's `?instance=`. It is how a
   * sign-in started elsewhere in the app hands off to this page, which owns
   * the interactive terminal those surfaces have no room for.
   */
  readonly focusedInstanceId?: string | null;
  /** Arrive at the Community agents group, from the route's `?section=community`. */
  readonly showCommunityAgents?: boolean;
} = {}) {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders();
  const primaryEnvironment = usePrimaryEnvironmentDescriptor();
  const computerLabel = thisComputerLabel(primaryEnvironment?.platform.os);
  const [isRefreshingProviders, setIsRefreshingProviders] = useState(false);
  const [isAddInstanceDialogOpen, setIsAddInstanceDialogOpen] = useState(false);
  const [openInstanceDetails, setOpenInstanceDetails] = useState<Record<string, boolean>>({});
  const [detailsSectionRequests, setDetailsSectionRequests] = useState<
    Record<string, { readonly section: ProviderDetailsSection; readonly request: number }>
  >({});
  const [seenSuggestionArrivalKey, setSeenSuggestionArrivalKey] = useState<string | null>(null);
  const locationHash = useLocation({ select: (location) => location.hash });
  // Extra accounts: rows that start sign-in as soon as they can (just added),
  // requests from the header's "+" to show an agent's add-account form, and
  // the account waiting for its removal to be confirmed.
  const [autoSignInIds, setAutoSignInIds] = useState<ReadonlySet<string>>(() => new Set());
  // Built-in agents turned on from a community copy's "Use the built-in …":
  // they install as soon as the server offers it.
  const [autoInstallIds, setAutoInstallIds] = useState<ReadonlySet<string>>(() => new Set());
  const [addAccountRequests, setAddAccountRequests] = useState<Record<string, number>>({});
  const [accountToRemove, setAccountToRemove] = useState<ProviderSettingsRow | null>(null);
  const [isRemovingAccount, setIsRemovingAccount] = useState(false);
  // Community agents: the one waiting for its removal to be confirmed, and a
  // counter that makes the community list read the registry again.
  const [communityAgentToRemove, setCommunityAgentToRemove] = useState<ProviderSettingsRow | null>(
    null,
  );
  const [isRemovingCommunityAgent, setIsRemovingCommunityAgent] = useState(false);
  const [communityRefreshRequest, setCommunityRefreshRequest] = useState(0);
  const settleAutoInstall = useCallback((instanceId: ProviderInstanceId) => {
    setAutoInstallIds((existing) => {
      if (!existing.has(instanceId)) return existing;
      const next = new Set(existing);
      next.delete(instanceId);
      return next;
    });
  }, []);
  const settleAutoSignIn = useCallback((instanceId: ProviderInstanceId) => {
    setAutoSignInIds((existing) => {
      if (!existing.has(instanceId)) return existing;
      const next = new Set(existing);
      next.delete(instanceId);
      return next;
    });
  }, []);
  useEffect(() => {
    if (focusedInstanceId === null) {
      return;
    }
    setOpenInstanceDetails((existing) =>
      existing[focusedInstanceId] === true ? existing : { ...existing, [focusedInstanceId]: true },
    );
  }, [focusedInstanceId]);
  const {
    pendingRateLimitResetCredit,
    isConsumingRateLimitResetCredit,
    requestRateLimitResetCredit,
    rateLimitResetCreditDialog,
  } = useProviderRateLimitResetCredit();
  const refreshingRef = useRef(false);
  const updateRunner = useProviderUpdateRunner(serverProviders);

  const textGenerationModelSelection = resolveAppModelSelectionState(settings, serverProviders);
  const textGenerationBackupModelSelection = resolveTextGenerationBackupModelSelectionState(
    settings,
    serverProviders,
    textGenerationModelSelection,
  );
  const textGenBackupInstanceId = textGenerationBackupModelSelection?.instanceId ?? null;
  const lastCheckedAt =
    serverProviders.length > 0
      ? serverProviders.reduce(
          (latest, provider) => (provider.checkedAt > latest ? provider.checkedAt : latest),
          serverProviders[0]!.checkedAt,
        )
      : null;

  const refreshProviders = useCallback(() => {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setIsRefreshingProviders(true);
    setCommunityRefreshRequest((request) => request + 1);
    void ensureLocalApi()
      .server.refreshProviders()
      .catch((error: unknown) => {
        console.warn("Failed to refresh providers", error);
      })
      .finally(() => {
        refreshingRef.current = false;
        setIsRefreshingProviders(false);
      });
  }, []);

  const rows = useMemo(() => deriveMaintainedProviderRows(settings), [settings]);
  const retiredRows = useMemo(() => deriveRetiredProviderSettingsRows(settings), [settings]);
  // A row that was just switched stays in its group until the pointer or
  // focus leaves the list, so it never jumps away from under the pointer.
  const [heldRowsState, setHeldRows] = useState<HeldProviderRows>(() => new Map());
  // A hold ends by itself once it no longer says anything: the row is gone, or
  // it is back in the group it was held in (switched back, or a failed write
  // rolled back). Adjusting state while rendering, so no stale hold is drawn.
  const heldRows = pruneHeldProviderRows(heldRowsState, rows);
  if (heldRows !== heldRowsState) setHeldRows(heldRows);
  const pointerInListRef = useRef(false);
  const releaseHeldRows = () => setHeldRows((held) => (held.size === 0 ? held : new Map()));
  const { inUse: inUseRows, notInUse: notInUseRows } = groupProviderRows(rows, heldRows);

  const providerInstancePatch = (row: ProviderSettingsRow, next: ProviderInstanceConfig) =>
    buildProviderInstanceUpdatePatch({
      settings,
      instanceId: row.instanceId,
      instance: next,
      driver: row.driver,
      isDefault: row.isDefault,
    });
  const updateProviderInstance = (row: ProviderSettingsRow, next: ProviderInstanceConfig) => {
    updateSettings(providerInstancePatch(row, next));
  };

  const setProviderInstanceEnabled = (
    row: ProviderSettingsRow,
    enabled: boolean,
    options?: { readonly holdInPlace?: boolean },
  ) => {
    if (options?.holdInPlace) setHeldRows((held) => holdProviderRow(held, row, enabled));
    return updateSettingsAndPersist(
      buildProviderEnablementPatch({ settings, changes: [{ row, enabled }] }),
    );
  };

  const deleteProviderInstance = (id: ProviderInstanceId) => {
    updateSettings({
      providerInstances: withoutProviderInstanceKey(settings.providerInstances, id),
      providerModelPreferences: withoutProviderInstanceKey(settings.providerModelPreferences, id),
      favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], id),
      ...(textGenBackupInstanceId === id ? { textGenerationBackupModelSelection: null } : {}),
    });
  };

  const updateProviderModelPreferences = (
    instanceId: ProviderInstanceId,
    next: {
      readonly hiddenModels: ReadonlyArray<string>;
      readonly modelOrder: ReadonlyArray<string>;
    },
  ) => {
    const hiddenModels = [...new Set(next.hiddenModels.filter((slug) => slug.trim().length > 0))];
    const modelOrder = [...new Set(next.modelOrder.filter((slug) => slug.trim().length > 0))];
    const rest = withoutProviderInstanceKey(settings.providerModelPreferences, instanceId);
    updateSettings({
      providerModelPreferences:
        hiddenModels.length === 0 && modelOrder.length === 0
          ? rest
          : {
              ...rest,
              [instanceId]: {
                hiddenModels,
                modelOrder,
              },
            },
    });
  };

  const updateProviderFavoriteModels = (
    instanceId: ProviderInstanceId,
    nextFavoriteModels: ReadonlyArray<string>,
  ) => {
    const favoriteModels = [
      ...new Set(nextFavoriteModels.map((slug) => slug.trim()).filter((slug) => slug.length > 0)),
    ];
    updateSettings({
      favorites: [
        ...withoutProviderInstanceFavorites(settings.favorites ?? [], instanceId),
        ...favoriteModels.map((model) => ({ provider: instanceId, model })),
      ],
    });
  };

  /** Restores a default slot's settings, leaving it on or off as it is. */
  const resetDefaultInstance = (driverKind: ProviderDriverKind, enabled: boolean) => {
    type LegacyProviderSettings = (typeof settings.providers)[keyof typeof settings.providers];
    const defaultLegacyProviders = DEFAULT_UNIFIED_SETTINGS.providers as Record<
      string,
      LegacyProviderSettings | undefined
    >;
    const defaultInstanceId = defaultInstanceIdForDriver(driverKind);
    const defaultLegacyProvider = defaultLegacyProviders[driverKind];
    if (defaultLegacyProvider === undefined) return;
    updateSettings({
      providers: {
        ...settings.providers,
        [driverKind]: { ...defaultLegacyProvider, enabled },
      } as typeof settings.providers,
      providerInstances: withoutProviderInstanceKey(settings.providerInstances, defaultInstanceId),
      providerModelPreferences: withoutProviderInstanceKey(
        settings.providerModelPreferences,
        defaultInstanceId,
      ),
      favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], defaultInstanceId),
    });
  };

  const openProviderRow = (instanceId: ProviderInstanceId) => {
    setOpenInstanceDetails((existing) =>
      existing[instanceId] === true ? existing : { ...existing, [instanceId]: true },
    );
    window.requestAnimationFrame(() => {
      document
        .querySelector(`[data-provider-instance-id="${CSS.escape(String(instanceId))}"]`)
        ?.scrollIntoView({ block: "nearest" });
    });
  };

  const requestAddAccount = (driver: ProviderDriverKind) => {
    const instanceId = defaultInstanceIdForDriver(driver);
    setAddAccountRequests((existing) => ({
      ...existing,
      [instanceId]: (existing[instanceId] ?? 0) + 1,
    }));
    openProviderRow(instanceId);
  };

  const addAccountControlsFor = (
    row: ProviderSettingsRow,
  ): ProviderAddAccountControls | undefined => {
    if (!supportsProviderAccounts(String(row.driver))) return undefined;
    const accounts = rows.filter(
      (candidate) => candidate.driver === row.driver && !candidate.isDefault,
    );
    return {
      agentName: getDriverOption(row.driver)?.label ?? String(row.driver),
      existingNames: accounts.map((account) => account.instance.displayName ?? ""),
      existingColors: accounts.map((account) => account.instance.accentColor),
      openRequest: addAccountRequests[row.instanceId] ?? 0,
      onAdded: (instanceId, startSignIn) => {
        if (startSignIn) {
          setAutoSignInIds((existing) => new Set(existing).add(instanceId));
        }
        openProviderRow(instanceId);
      },
    };
  };

  const confirmRemoveAccount = async () => {
    const row = accountToRemove;
    if (!row || isRemovingAccount) return;
    setIsRemovingAccount(true);
    try {
      await ensureLocalApi().server.removeProviderAccount({ instanceId: row.instanceId });
      // Favorites and model order live on this device; the server removed the rest.
      updateSettings({
        providerModelPreferences: withoutProviderInstanceKey(
          settings.providerModelPreferences,
          row.instanceId,
        ),
        favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], row.instanceId),
      });
      setAccountToRemove(null);
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't remove the account",
          error,
        }),
      );
    } finally {
      setIsRemovingAccount(false);
    }
  };

  const confirmRemoveCommunityAgent = async () => {
    const row = communityAgentToRemove;
    if (!row || isRemovingCommunityAgent) return;
    setIsRemovingCommunityAgent(true);
    try {
      await ensureLocalApi().server.removeAcpRegistryAgent({ instanceId: row.instanceId });
      // Favorites and model order live on this device; the server removed the rest.
      updateSettings({
        providerModelPreferences: withoutProviderInstanceKey(
          settings.providerModelPreferences,
          row.instanceId,
        ),
        favorites: withoutProviderInstanceFavorites(settings.favorites ?? [], row.instanceId),
      });
      setCommunityAgentToRemove(null);
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: `Couldn't remove ${row.instance.displayName ?? "the agent"}`,
          reason: communityAgentErrorText(error, "Try again in a moment."),
        }),
      );
    } finally {
      setIsRemovingCommunityAgent(false);
    }
  };

  const communityAgentIds = useMemo(
    () =>
      new Set(
        rows.flatMap((row) => {
          const agentId =
            row.driver === ACP_REGISTRY_DRIVER_KIND
              ? (row.instance.config as { readonly agentId?: unknown } | undefined)?.agentId
              : undefined;
          return typeof agentId === "string" ? [agentId] : [];
        }),
      ),
    [rows],
  );
  // "this Mac" where the agents run on the computer in front of the user;
  // from a phone or another computer, that computer's name.
  const agentsRunHere =
    window.desktopBridge !== undefined || isLoopbackHostname(window.location.hostname);
  const agentComputerName = agentsRunHere
    ? computerLabel
    : (primaryEnvironment?.label ?? "the computer Threadlines runs on");

  const { suggestionDriverCounts, suggestionAnchorByDriver } = useMemo(() => {
    const grouped = new Map<SuggestionDriverKind, Array<ProviderSettingsRow>>();
    for (const row of rows) {
      if (!isSuggestionDriverKind(row.driver)) continue;
      const list = grouped.get(row.driver);
      if (list) {
        list.push(row);
      } else {
        grouped.set(row.driver, [row]);
      }
    }
    const counts = new Map<SuggestionDriverKind, number>();
    const anchors = new Map<SuggestionDriverKind, ProviderInstanceId>();
    for (const [driver, driverRows] of grouped) {
      counts.set(driver, driverRows.length);
      const anchor =
        driverRows.find((candidate) => candidate.isDefault && isProviderRowEnabled(candidate)) ??
        driverRows.find(isProviderRowEnabled) ??
        driverRows.find((candidate) => candidate.isDefault) ??
        driverRows[0];
      if (anchor) {
        anchors.set(driver, anchor.instanceId);
      }
    }
    return { suggestionDriverCounts: counts, suggestionAnchorByDriver: anchors };
  }, [rows]);

  const arrivalPlace = placeIdFromArrivalHash(locationHash);
  const arrivalSuggestionDriver =
    arrivalPlace !== null && arrivalPlace in SUGGESTION_PLACE_DRIVER
      ? SUGGESTION_PLACE_DRIVER[arrivalPlace as keyof typeof SUGGESTION_PLACE_DRIVER]
      : arrivalPlace === SUGGESTIONS_SECTION_PLACE.place
        ? ((["claudeAgent", "codex", "antigravity"] as const).find((driver) => {
            const anchorId = suggestionAnchorByDriver.get(driver);
            const anchorRow = rows.find((row) => row.instanceId === anchorId);
            return anchorRow !== undefined && isProviderRowEnabled(anchorRow);
          }) ??
          (["claudeAgent", "codex", "antigravity"] as const).find((driver) =>
            suggestionAnchorByDriver.has(driver),
          ) ??
          null)
        : null;
  const arrivalAnchorId =
    arrivalSuggestionDriver !== null
      ? suggestionAnchorByDriver.get(arrivalSuggestionDriver)
      : undefined;
  const arrivalKey =
    arrivalAnchorId !== undefined ? `${locationHash}\n${String(arrivalAnchorId)}` : null;
  if (arrivalKey !== seenSuggestionArrivalKey) {
    setSeenSuggestionArrivalKey(arrivalKey);
    if (arrivalAnchorId !== undefined) {
      setOpenInstanceDetails((existing) =>
        existing[arrivalAnchorId] === true ? existing : { ...existing, [arrivalAnchorId]: true },
      );
      setDetailsSectionRequests((existing) => ({
        ...existing,
        [arrivalAnchorId]: {
          section: "configuration",
          request: (existing[arrivalAnchorId]?.request ?? 0) + 1,
        },
      }));
    }
  }

  const renderRow = (row: ProviderSettingsRow) => {
    const isCommunityAgent = row.driver === ACP_REGISTRY_DRIVER_KIND;
    const isRetiredDriver = isRetiredProviderDriver(row.driver);
    const driverOption = getDriverOption(row.driver);
    const liveProvider = serverProviders.find(
      (candidate) => candidate.instanceId === row.instanceId,
    );
    const modelPreferences = settings.providerModelPreferences?.[row.instanceId] ?? {
      hiddenModels: [],
      modelOrder: [],
    };
    const favoriteModels = (settings.favorites ?? [])
      .filter((favorite) => favorite.provider === row.instanceId)
      .map((favorite) => favorite.model);
    const providerResetCredits = liveProvider?.accountUsage?.rateLimitResetCredits;
    const canResetProviderUsage = canViewProviderRateLimitResetCredits(
      liveProvider,
      providerResetCredits,
    );
    const resetLabel = driverOption?.label ?? String(row.driver);
    // A community agent Threadlines now has built in: offered while the
    // built-in one is off.
    const builtInDriver = isCommunityAgent ? liveProvider?.community?.builtInDriver : undefined;
    const builtInRow = builtInDriver
      ? rows.find((candidate) => candidate.isDefault && candidate.driver === builtInDriver)
      : undefined;
    const builtInReplacement =
      builtInRow && !isProviderRowEnabled(builtInRow)
        ? {
            label: getDriverOption(builtInRow.driver)?.label ?? String(builtInRow.driver),
            onUse: () => {
              setAutoInstallIds((existing) => new Set(existing).add(builtInRow.instanceId));
              setOpenInstanceDetails((existing) => ({
                ...existing,
                [builtInRow.instanceId]: true,
              }));
              void setProviderInstanceEnabled(builtInRow, true);
            },
          }
        : undefined;
    return (
      <ProviderInstanceCard
        key={row.instanceId}
        instanceId={row.instanceId}
        instance={row.instance}
        driverOption={driverOption}
        liveProvider={liveProvider}
        isExpanded={openInstanceDetails[row.instanceId] ?? false}
        signInHandoffActive={row.instanceId === focusedInstanceId}
        onExpandedChange={(open) =>
          setOpenInstanceDetails((existing) => ({
            ...existing,
            [row.instanceId]: open,
          }))
        }
        onUpdate={(next) => updateProviderInstance(row, next)}
        onSaveInstance={(next) => updateSettingsAndPersist(providerInstancePatch(row, next))}
        onEnabledChange={(enabled, options) => setProviderInstanceEnabled(row, enabled, options)}
        // A community agent or retired driver entry is removed by the server
        // (its owned files go too), never just dropped from settings.
        onDelete={
          row.isDefault || isCommunityAgent || isRetiredDriver
            ? undefined
            : () => deleteProviderInstance(row.instanceId)
        }
        onRemoveAccount={
          isCommunityAgent
            ? () => setCommunityAgentToRemove(row)
            : isRetiredDriver || (!row.isDefault && supportsProviderAccounts(String(row.driver)))
              ? () => setAccountToRemove(row)
              : undefined
        }
        removeLabel={isCommunityAgent || isRetiredDriver ? "Remove" : undefined}
        remoteComputerName={agentsRunHere ? undefined : agentComputerName}
        addAccount={addAccountControlsFor(row)}
        autoSignIn={autoSignInIds.has(row.instanceId)}
        onAutoSignInSettled={settleAutoSignIn}
        autoInstall={autoInstallIds.has(row.instanceId)}
        onAutoInstallSettled={settleAutoInstall}
        builtInReplacement={builtInReplacement}
        sharedSuggestionAccounts={
          isSuggestionDriverKind(row.driver) && (suggestionDriverCounts.get(row.driver) ?? 0) > 1
        }
        suggestionPlaceAnchor={
          isSuggestionDriverKind(row.driver) &&
          suggestionAnchorByDriver.get(row.driver) === row.instanceId
        }
        detailsSectionRequest={detailsSectionRequests[row.instanceId]}
        onResetDefaults={
          row.isDefault && row.isDirty
            ? () => resetDefaultInstance(row.driver, isProviderRowEnabled(row))
            : undefined
        }
        computerLabel={computerLabel}
        hiddenModels={modelPreferences.hiddenModels}
        favoriteModels={favoriteModels}
        modelOrder={modelPreferences.modelOrder}
        onHiddenModelsChange={(hiddenModels) =>
          updateProviderModelPreferences(row.instanceId, {
            ...modelPreferences,
            hiddenModels,
          })
        }
        onFavoriteModelsChange={(favoriteModels) =>
          updateProviderFavoriteModels(row.instanceId, favoriteModels)
        }
        onModelOrderChange={(modelOrder) =>
          updateProviderModelPreferences(row.instanceId, {
            ...modelPreferences,
            modelOrder,
          })
        }
        updateControls={updateRunner.controlsFor(liveProvider)}
        onResetAccountUsage={
          canResetProviderUsage && providerResetCredits
            ? () =>
                requestRateLimitResetCredit({
                  instanceId: row.instanceId,
                  accountId: liveProvider?.auth.accountId,
                  providerLabel: liveProvider?.displayName?.trim() || resetLabel,
                  resetCredits: providerResetCredits,
                })
            : undefined
        }
        accountUsageResetInFlight={
          pendingRateLimitResetCredit?.instanceId === row.instanceId
            ? isConsumingRateLimitResetCredit
            : undefined
        }
      />
    );
  };

  return (
    <SettingsPageContainer>
      <SettingsPageHeader
        section="/settings/providers"
        description={`Agents run on ${primaryEnvironment?.label ?? computerLabel}. Favorites and model order are saved on this device.`}
        actions={
          <div className="flex items-center gap-1">
            <ProviderLastChecked lastCheckedAt={lastCheckedAt} />
            <Button
              size="xs"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              disabled={isRefreshingProviders}
              onClick={() => void refreshProviders()}
              aria-label="Refresh provider status"
            >
              {isRefreshingProviders ? (
                <LoaderIcon className="size-3 animate-spin" />
              ) : (
                <RefreshCwIcon className="size-3" />
              )}
              Check again
            </Button>
            <Button
              size="xs"
              variant="ghost"
              className="text-muted-foreground hover:text-foreground"
              render={<Link to="/setup" />}
            >
              Open setup
            </Button>
            <Menu>
              <MenuTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    className="size-6 rounded-sm p-0 text-muted-foreground hover:text-foreground"
                    aria-label="Add an account or provider instance"
                  />
                }
              >
                <PlusIcon className="size-3" />
              </MenuTrigger>
              <MenuPopup align="end" className="min-w-52">
                {PROVIDER_ACCOUNT_DRIVER_KINDS.map((driver) => (
                  <MenuItem
                    key={driver}
                    onClick={() => requestAddAccount(ProviderDriverKind.make(driver))}
                  >
                    {addAccountMenuLabel(
                      getDriverOption(ProviderDriverKind.make(driver))?.label ?? driver,
                    )}
                  </MenuItem>
                ))}
                <MenuSeparator />
                <MenuItem onClick={() => setIsAddInstanceDialogOpen(true)}>
                  Custom instance…
                </MenuItem>
              </MenuPopup>
            </Menu>
          </div>
        }
      />
      <SettingsGroup>
        <ProviderUsageLinkRow />
      </SettingsGroup>
      <div
        className="flex flex-col"
        onPointerEnter={() => {
          pointerInListRef.current = true;
        }}
        onPointerLeave={() => {
          pointerInListRef.current = false;
          releaseHeldRows();
        }}
        // Keyboard: let go once focus moves on, unless the pointer is still
        // over the list (a click on a row's empty space blurs the switch too).
        onBlur={(event) => {
          if (pointerInListRef.current) return;
          if (!event.currentTarget.contains(event.relatedTarget)) releaseHeldRows();
        }}
      >
        {/* One keyed list, headings included: a row that moves between the
            groups is reordered, not remounted, so it keeps its open state and
            a one-click install that is waiting for the server. Rows draw the
            group behind each run (AgentRow, data-group-row). */}
        {[
          <ProviderGroupHeading
            key="heading:in-use"
            label="In use"
            count={inUseRows.length}
            first
          />,
          ...(inUseRows.length > 0
            ? inUseRows.map(renderRow)
            : [
                <p
                  key="empty:in-use"
                  data-group-row=""
                  className="px-3.5 py-3 text-[12.5px] text-muted-foreground"
                >
                  No agents are turned on. Turn one on below, or{" "}
                  <Link className="text-foreground hover:text-primary-readable" to="/setup">
                    open setup
                  </Link>
                  .
                </p>,
              ]),
          ...(notInUseRows.length > 0
            ? [
                <ProviderGroupHeading
                  key="heading:not-in-use"
                  label="Not in use"
                  count={notInUseRows.length}
                />,
                ...notInUseRows.map(renderRow),
              ]
            : []),
          ...(retiredRows.length > 0
            ? [
                <ProviderGroupHeading
                  key="heading:retired"
                  label="Retired"
                  count={retiredRows.length}
                />,
                ...retiredRows.map(renderRow),
              ]
            : []),
        ]}
      </div>

      <CommunityAgentsSection
        addedAgentIds={communityAgentIds}
        computerName={agentComputerName}
        refreshRequest={communityRefreshRequest}
        revealOnArrival={showCommunityAgents}
        onAdded={openProviderRow}
      />

      <AddProviderInstanceDialog
        open={isAddInstanceDialogOpen}
        onOpenChange={setIsAddInstanceDialogOpen}
      />
      <AlertDialog
        open={communityAgentToRemove !== null}
        onOpenChange={(open) => {
          if (!open && !isRemovingCommunityAgent) setCommunityAgentToRemove(null);
        }}
      >
        <AlertDialogPopup>
          {communityAgentToRemove ? (
            <>
              <AlertDialogHeader>
                <AlertDialogTitle>
                  Remove {communityAgentToRemove.instance.displayName ?? "this agent"}?
                </AlertDialogTitle>
                <AlertDialogDescription>
                  Threadlines stops it and deletes the files it installed on {agentComputerName}.
                  Threads that used it keep their history. The agent's own settings and sign-in,
                  wherever it keeps them, are left as they are.
                </AlertDialogDescription>
              </AlertDialogHeader>
              <AlertDialogFooter>
                <AlertDialogClose
                  render={<Button variant="outline" />}
                  disabled={isRemovingCommunityAgent}
                >
                  Cancel
                </AlertDialogClose>
                <Button
                  variant="destructive"
                  disabled={isRemovingCommunityAgent}
                  onClick={() => void confirmRemoveCommunityAgent()}
                >
                  {isRemovingCommunityAgent ? "Removing…" : "Remove"}
                </Button>
              </AlertDialogFooter>
            </>
          ) : null}
        </AlertDialogPopup>
      </AlertDialog>
      <AlertDialog
        open={accountToRemove !== null}
        onOpenChange={(open) => {
          if (!open && !isRemovingAccount) setAccountToRemove(null);
        }}
      >
        <AlertDialogPopup>
          {accountToRemove ? (
            <RemoveAccountDialogBody
              row={accountToRemove}
              agentName={
                getDriverOption(accountToRemove.driver)?.label ?? String(accountToRemove.driver)
              }
              removing={isRemovingAccount}
              onConfirm={() => void confirmRemoveAccount()}
            />
          ) : null}
        </AlertDialogPopup>
      </AlertDialog>
      {rateLimitResetCreditDialog}
    </SettingsPageContainer>
  );
}

/** What removing an extra account does, said before it happens. */
function RemoveAccountDialogBody(props: {
  readonly row: ProviderSettingsRow;
  readonly agentName: string;
  readonly removing: boolean;
  readonly onConfirm: () => void;
}) {
  const retired = isRetiredProviderDriver(props.row.driver);
  const name = formatProviderInstanceName({
    agentName: retired ? "Grok" : props.agentName,
    displayName: props.row.instance.displayName,
    isDefault: String(props.row.instanceId) === String(props.row.driver),
  });
  const ownedFolder = isThreadlinesAccountFolder({
    instanceId: String(props.row.instanceId),
    driver: String(props.row.driver),
    config: props.row.instance.config,
  });
  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>Remove {name}?</AlertDialogTitle>
        <AlertDialogDescription>
          {retired
            ? ownedFolder
              ? "Threadlines removes this retired Grok entry and deletes the private folder it made for it. Existing Grok threads keep their history, and ~/.grok is left untouched."
              : "Threadlines removes this retired Grok entry from settings. Existing Grok threads keep their history, and ~/.grok is left untouched."
            : ownedFolder
              ? `Threadlines signs this account out and deletes its private folder. Its chats stay, and can continue on another ${props.agentName} account.`
              : "Threadlines stops using this account. Your folder and the sign-in in it are left as they are."}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" />} disabled={props.removing}>
          Cancel
        </AlertDialogClose>
        <Button variant="destructive" disabled={props.removing} onClick={props.onConfirm}>
          {props.removing ? "Removing…" : retired ? "Remove" : "Remove account"}
        </Button>
      </AlertDialogFooter>
    </>
  );
}

function buildAutoArchiveConfirmationMessage(input: {
  readonly action: "enable" | "archive-now";
  readonly days: Exclude<AutoArchiveInactiveThreadsDays, 0>;
  readonly groups: ReadonlyArray<AutoArchiveProjectGroup>;
}): string {
  const count = input.groups.reduce((total, group) => total + group.count, 0);
  const projectLines = input.groups.slice(0, 6).map((group) => {
    const projectName = group.project?.name ?? "Unknown project";
    return `- ${projectName}: ${formatThreadCount(group.count)}`;
  });
  const remainingProjectCount = input.groups.length - projectLines.length;

  return [
    input.action === "enable"
      ? `Enable auto-archive after ${input.days} days?`
      : `Archive ${formatThreadCount(count)} inactive now?`,
    `This will move ${formatThreadCount(count)} inactive for ${input.days}+ days into Archive.`,
    "Pinned, running, approval, user-input, and actionable plan threads are skipped.",
    "",
    ...projectLines,
    ...(remainingProjectCount > 0 ? [`- ${remainingProjectCount} more projects`] : []),
  ].join("\n");
}

function AutoArchiveCandidatePreview({
  groups,
  days,
}: {
  readonly groups: ReadonlyArray<AutoArchiveProjectGroup>;
  readonly days: Exclude<AutoArchiveInactiveThreadsDays, 0>;
}) {
  if (groups.length === 0) {
    return (
      <div className="mt-3 border-t border-group-divider py-2.5 text-xs text-muted-foreground">
        No threads are currently inactive for {days}+ days.
      </div>
    );
  }

  const visibleGroups = groups.slice(0, 5);
  const remainingGroupCount = groups.length - visibleGroups.length;

  return (
    <div className="mt-3 border-t border-group-divider py-2.5">
      <div className="grid gap-1.5 text-xs">
        {visibleGroups.map((group) => (
          <div
            key={`${group.threads[0]?.environmentId ?? "unknown"}:${group.threads[0]?.projectId ?? "unknown"}`}
            className="flex min-w-0 items-center justify-between gap-3"
          >
            <span className="min-w-0 truncate text-muted-foreground">
              {group.project?.name ?? "Unknown project"}
            </span>
            <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
              {formatThreadCount(group.count)}
            </span>
          </div>
        ))}
        {remainingGroupCount > 0 ? (
          <div className="text-xs text-muted-foreground">
            {remainingGroupCount} more projects have eligible inactive threads.
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function ArchivedThreadsPanel({ hostedStatic }: { readonly hostedStatic: boolean }) {
  const queryClient = useQueryClient();
  const projects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const sidebarThreads = useStore(useShallow(selectSidebarThreadsAcrossEnvironments));
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const { unarchiveThread, deleteThread, confirmAndDeleteThread } = useThreadActions();
  const usageEnvironmentTargets = useUsageEnvironmentTargets();
  const environmentNameById = useMemo(
    () => new Map(usageEnvironmentTargets.map((target) => [target.environmentId, target.label])),
    [usageEnvironmentTargets],
  );
  const [isArchivingInactiveThreads, setIsArchivingInactiveThreads] = useState(false);
  const [isDeletingArchivedThreads, setIsDeletingArchivedThreads] = useState(false);
  const [archivedThreadDeleteAgeDays, setArchivedThreadDeleteAgeDays] =
    useState<ArchivedThreadDeleteAgeDays>(DEFAULT_ARCHIVED_THREAD_DELETE_AGE_DAYS);
  const [rowStorageEstimateState, setRowStorageEstimateState] = useState<{
    readonly selectionKey: string;
    readonly byEnvironment: ReadonlyMap<
      EnvironmentId,
      OrchestrationEstimateThreadStorageResult | null
    >;
  } | null>(null);
  const [isEstimatingRowStorage, setIsEstimatingRowStorage] = useState(false);
  const [bulkDeleteDialog, setBulkDeleteDialog] = useState<{
    readonly sessionId: number;
    readonly days: ArchivedThreadDeleteAgeDays;
    readonly threads: ReadonlyArray<ArchivedThreadItem>;
    readonly groups: ReadonlyArray<{
      readonly projectKey: string;
      readonly projectName: string | null;
      readonly count: number;
    }>;
    readonly environmentIds: ReadonlyArray<EnvironmentId>;
    readonly estimatesByEnvironment: ReadonlyMap<
      EnvironmentId,
      OrchestrationEstimateThreadStorageResult | null
    >;
    readonly isEstimatingBase: boolean;
    readonly isMeasuringWorktrees: boolean;
  } | null>(null);
  const bulkDeleteDialogSessionCounterRef = useRef(0);
  const environmentIds = useMemo(
    () => [...new Set(projects.map((project) => project.environmentId))],
    [projects],
  );
  const {
    snapshots: archivedSnapshots,
    error: archiveError,
    isLoading: isLoadingArchive,
    refresh: refreshArchivedThreads,
  } = useArchivedThreadSnapshots(environmentIds);
  // Until the first workspace snapshot lands there are no projects to ask for archives,
  // which would otherwise read as "No archived threads". Same rule as the chat index.
  const bootstrapComplete = useStore(selectBootstrapCompleteForActiveEnvironment);
  const isWorkspaceLoading = !hostedStatic && !bootstrapComplete;
  const autoArchivePreviewDays = resolveAutoArchivePreviewDays(
    settings.autoArchiveInactiveThreadsDays,
  );
  const inactiveThreadCandidates = useMemo(
    () =>
      selectAutoArchiveCandidates({
        threads: sidebarThreads,
        projects,
        inactiveDays: autoArchivePreviewDays,
      }),
    [autoArchivePreviewDays, projects, sidebarThreads],
  );
  const inactiveThreadGroups = useMemo(
    () =>
      groupAutoArchiveCandidatesByProject({
        candidates: inactiveThreadCandidates,
        projects,
      }),
    [inactiveThreadCandidates, projects],
  );

  const archivedThreads = useMemo((): ReadonlyArray<ArchivedThreadItem> => {
    const projectsByKey = new Map<string, ArchivedThreadProject>();
    for (const { environmentId, snapshot } of archivedSnapshots) {
      for (const project of snapshot.projects) {
        const key = `${environmentId}:${project.id}`;
        projectsByKey.set(key, {
          key,
          id: project.id,
          environmentId,
          name: project.title,
          cwd: project.workspaceRoot,
        });
      }
    }

    return archivedSnapshots
      .flatMap(({ environmentId, snapshot }) =>
        snapshot.threads.flatMap((thread) => {
          const project = projectsByKey.get(`${environmentId}:${thread.projectId}`);
          return project ? [{ ...thread, environmentId, project }] : [];
        }),
      )
      .toSorted(compareArchivedThreadsNewestFirst);
  }, [archivedSnapshots]);

  const archivedDeleteSelection = useMemo(() => {
    const nowMs = Date.now();
    const threads = archivedThreads.filter((thread) =>
      isArchivedThreadOlderThan({
        archivedAt: thread.archivedAt,
        olderThanDays: archivedThreadDeleteAgeDays,
        nowMs,
      }),
    );
    const groupsByProjectKey = new Map<
      string,
      { projectKey: string; projectName: string; count: number }
    >();
    for (const thread of threads) {
      const group = groupsByProjectKey.get(thread.project.key);
      groupsByProjectKey.set(thread.project.key, {
        projectKey: thread.project.key,
        projectName: thread.project.name,
        count: (group?.count ?? 0) + 1,
      });
    }

    return { groups: [...groupsByProjectKey.values()], threads };
  }, [archivedThreads, archivedThreadDeleteAgeDays]);

  const archivedDeleteSelectionByEnvironment = useMemo(() => {
    const grouped = new Map<EnvironmentId, Array<ThreadId>>();
    for (const thread of archivedDeleteSelection.threads) {
      const list = grouped.get(thread.environmentId) ?? [];
      list.push(thread.id);
      grouped.set(thread.environmentId, list);
    }
    return grouped;
  }, [archivedDeleteSelection.threads]);

  const archivedDeleteSelectionKey = useMemo(
    () =>
      archivedDeleteSelection.threads
        .map((thread) => `${thread.environmentId}:${thread.id}`)
        .toSorted()
        .join(","),
    [archivedDeleteSelection.threads],
  );

  const isBulkDeleteFrozen = bulkDeleteDialog !== null || isDeletingArchivedThreads;

  useEffect(() => {
    if (isBulkDeleteFrozen) {
      return;
    }
    if (archivedDeleteSelection.threads.length === 0) {
      setRowStorageEstimateState(null);
      setIsEstimatingRowStorage(false);
      return;
    }
    if (rowStorageEstimateState?.selectionKey === archivedDeleteSelectionKey) {
      return;
    }

    let cancelled = false;
    setIsEstimatingRowStorage(true);

    const entries = [...archivedDeleteSelectionByEnvironment.entries()];
    void Promise.all(
      entries.map(async ([environmentId, threadIds]) => {
        const api = readEnvironmentApi(environmentId);
        if (!api?.orchestration.estimateThreadStorage) {
          return [environmentId, null] as const;
        }
        try {
          const result = await api.orchestration.estimateThreadStorage({
            threadIds,
            includeWorktrees: false,
          });
          return [environmentId, result] as const;
        } catch {
          return [environmentId, null] as const;
        }
      }),
    ).then((resolved) => {
      if (cancelled) return;
      setRowStorageEstimateState({
        selectionKey: archivedDeleteSelectionKey,
        byEnvironment: new Map(resolved),
      });
      setIsEstimatingRowStorage(false);
    });

    return () => {
      cancelled = true;
    };
  }, [
    archivedDeleteSelection.threads.length,
    archivedDeleteSelectionByEnvironment,
    archivedDeleteSelectionKey,
    isBulkDeleteFrozen,
    rowStorageEstimateState?.selectionKey,
  ]);

  const aggregatedRowStorageEstimate = useMemo(() => {
    if (
      rowStorageEstimateState === null ||
      rowStorageEstimateState.selectionKey !== archivedDeleteSelectionKey
    ) {
      return null;
    }
    const environments = [...archivedDeleteSelectionByEnvironment.keys()].map((environmentId) => ({
      environmentId,
      environmentName: environmentNameById.get(environmentId) ?? null,
      estimate: rowStorageEstimateState.byEnvironment.get(environmentId) ?? null,
    }));
    return aggregateArchivedStorageEstimates({ environments });
  }, [
    archivedDeleteSelectionByEnvironment,
    archivedDeleteSelectionKey,
    environmentNameById,
    rowStorageEstimateState,
  ]);

  const bulkDeleteDialogSessionId = bulkDeleteDialog?.sessionId ?? null;

  useEffect(() => {
    if (bulkDeleteDialogSessionId === null) {
      return;
    }
    const snapshot = bulkDeleteDialog;
    if (!snapshot) {
      return;
    }

    const threadIdsByEnv = new Map<EnvironmentId, Array<ThreadId>>();
    for (const thread of snapshot.threads) {
      const list = threadIdsByEnv.get(thread.environmentId) ?? [];
      list.push(thread.id);
      threadIdsByEnv.set(thread.environmentId, list);
    }

    const environmentsToMeasure = snapshot.environmentIds.filter((environmentId) => {
      if (snapshot.isEstimatingBase) return true;
      const existing = snapshot.estimatesByEnvironment.get(environmentId);
      return (
        existing !== null &&
        existing !== undefined &&
        existing.orphanedWorktrees.some((wt) => wt.bytes === null)
      );
    });

    if (environmentsToMeasure.length === 0) {
      return;
    }

    let cancelled = false;
    void Promise.all(
      environmentsToMeasure.map(async (environmentId) => {
        const api = readEnvironmentApi(environmentId);
        const threadIds = threadIdsByEnv.get(environmentId) ?? [];
        if (!api?.orchestration.estimateThreadStorage || threadIds.length === 0) {
          return [environmentId, null] as const;
        }
        try {
          const result = await api.orchestration.estimateThreadStorage({
            threadIds,
            includeWorktrees: true,
          });
          return [environmentId, result] as const;
        } catch {
          return [
            environmentId,
            snapshot.estimatesByEnvironment.get(environmentId) ?? null,
          ] as const;
        }
      }),
    ).then((measured) => {
      if (cancelled) return;
      setBulkDeleteDialog((current) => {
        if (!current || current.sessionId !== bulkDeleteDialogSessionId) {
          return current;
        }
        const nextMap = new Map(current.estimatesByEnvironment);
        for (const [environmentId, result] of measured) {
          nextMap.set(environmentId, result);
        }
        return {
          ...current,
          estimatesByEnvironment: nextMap,
          isEstimatingBase: false,
          isMeasuringWorktrees: false,
        };
      });
    });

    return () => {
      cancelled = true;
    };
    // Trigger once per dialog open session; snapshot fields are frozen at open time.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bulkDeleteDialogSessionId]);

  const aggregatedDialogEstimate = useMemo(() => {
    if (!bulkDeleteDialog) return null;
    const environments = bulkDeleteDialog.environmentIds.map((environmentId) => ({
      environmentId,
      environmentName: environmentNameById.get(environmentId) ?? null,
      estimate: bulkDeleteDialog.estimatesByEnvironment.get(environmentId) ?? null,
    }));
    return aggregateArchivedStorageEstimates({ environments });
  }, [bulkDeleteDialog, environmentNameById]);

  const handleAutoArchiveDaysChange = useCallback(
    async (value: string) => {
      const nextDays = parseAutoArchiveDays(value);
      if (nextDays === null || nextDays === settings.autoArchiveInactiveThreadsDays) {
        return;
      }

      if (nextDays !== 0) {
        const nextCandidates = selectAutoArchiveCandidates({
          threads: sidebarThreads,
          projects,
          inactiveDays: nextDays,
        });
        if (nextCandidates.length > 0) {
          const confirmed = await ensureLocalApi().dialogs.confirm(
            buildAutoArchiveConfirmationMessage({
              action: "enable",
              days: nextDays,
              groups: groupAutoArchiveCandidatesByProject({
                candidates: nextCandidates,
                projects,
              }),
            }),
          );
          if (!confirmed) {
            return;
          }
        }
      }

      updateSettings({ autoArchiveInactiveThreadsDays: nextDays });
    },
    [projects, settings.autoArchiveInactiveThreadsDays, sidebarThreads, updateSettings],
  );

  const archiveInactiveThreadsNow = useCallback(async () => {
    if (inactiveThreadCandidates.length === 0 || isArchivingInactiveThreads) {
      return;
    }

    const confirmed = await ensureLocalApi().dialogs.confirm(
      buildAutoArchiveConfirmationMessage({
        action: "archive-now",
        days: autoArchivePreviewDays,
        groups: inactiveThreadGroups,
      }),
    );
    if (!confirmed) {
      return;
    }

    setIsArchivingInactiveThreads(true);
    let archivedCount = 0;
    let failedCount = 0;

    try {
      for (const thread of inactiveThreadCandidates) {
        // Checked again as each goes: while the confirmation was open it may
        // have started working or set a check-back.
        const state = useStore.getState();
        const latest = selectSidebarThreadSummaryByRef(
          state,
          scopeThreadRef(thread.environmentId, thread.id),
        );
        if (
          latest === undefined ||
          selectAutoArchiveCandidates({
            threads: [latest],
            projects: selectProjectsAcrossEnvironments(state),
            inactiveDays: autoArchivePreviewDays,
          }).length === 0
        ) {
          continue;
        }
        const api = readEnvironmentApi(thread.environmentId);
        if (!api) {
          failedCount += 1;
          continue;
        }

        try {
          await api.orchestration.dispatchCommand({
            type: "thread.archive",
            commandId: newCommandId(),
            threadId: thread.id,
          });
          archivedCount += 1;
          refreshArchivedThreadsForEnvironment(thread.environmentId);
        } catch (error) {
          failedCount += 1;
          console.warn("Failed to archive inactive thread", {
            threadId: thread.id,
            environmentId: thread.environmentId,
            error,
          });
        }

        await waitForInactiveThreadArchiveCommandSlot();
      }

      if (archivedCount > 0) {
        toastManager.add({
          type: "success",
          title:
            archivedCount === 1
              ? "Archived one inactive thread"
              : `Archived ${archivedCount} inactive threads`,
          description: "Archived threads stay available from this page.",
        });
        refreshArchivedThreads();
      }

      if (failedCount > 0) {
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title:
              failedCount === 1
                ? "One inactive thread couldn't be archived"
                : `${failedCount} inactive threads couldn't be archived`,
            description: "Some computers may still be reconnecting.",
          }),
        );
      }
    } finally {
      setIsArchivingInactiveThreads(false);
    }
  }, [
    autoArchivePreviewDays,
    inactiveThreadCandidates,
    inactiveThreadGroups,
    isArchivingInactiveThreads,
    refreshArchivedThreads,
  ]);

  const handleArchivedThreadDeleteAgeChange = useCallback((value: string) => {
    const nextDays = parseArchivedThreadDeleteAgeDays(value);
    if (nextDays !== null) {
      setArchivedThreadDeleteAgeDays(nextDays);
    }
  }, []);

  const openBulkDeleteDialog = useCallback(() => {
    const threads = archivedDeleteSelection.threads;
    if (threads.length === 0 || isDeletingArchivedThreads) {
      return;
    }
    const selectionEnvironmentIds = [...archivedDeleteSelectionByEnvironment.keys()];
    const hasCurrentRowEstimate =
      rowStorageEstimateState !== null &&
      rowStorageEstimateState.selectionKey === archivedDeleteSelectionKey;
    const initialEstimates = hasCurrentRowEstimate
      ? new Map(rowStorageEstimateState.byEnvironment)
      : new Map<EnvironmentId, OrchestrationEstimateThreadStorageResult | null>();
    const needsWorktreeMeasurement =
      !hasCurrentRowEstimate ||
      selectionEnvironmentIds.some((environmentId) => {
        const entry = initialEstimates.get(environmentId);
        return (
          entry !== null &&
          entry !== undefined &&
          entry.orphanedWorktrees.some((wt) => wt.bytes === null)
        );
      });

    bulkDeleteDialogSessionCounterRef.current += 1;
    setBulkDeleteDialog({
      sessionId: bulkDeleteDialogSessionCounterRef.current,
      days: archivedThreadDeleteAgeDays,
      threads,
      groups: archivedDeleteSelection.groups,
      environmentIds: selectionEnvironmentIds,
      estimatesByEnvironment: initialEstimates,
      isEstimatingBase: !hasCurrentRowEstimate,
      isMeasuringWorktrees: needsWorktreeMeasurement,
    });
  }, [
    archivedDeleteSelection,
    archivedDeleteSelectionByEnvironment,
    archivedDeleteSelectionKey,
    archivedThreadDeleteAgeDays,
    isDeletingArchivedThreads,
    rowStorageEstimateState,
  ]);

  const executeBulkDeleteArchivedThreads = useCallback(
    async (options: { readonly deleteOrphanedWorktrees: boolean }) => {
      const dialogSnapshot = bulkDeleteDialog;
      if (!dialogSnapshot || isDeletingArchivedThreads) {
        return;
      }

      setBulkDeleteDialog(null);
      setIsDeletingArchivedThreads(true);

      let deletedCount = 0;
      let skippedCount = 0;
      let failedCount = 0;
      let removedWorktreeCount = 0;
      let failedWorktreeCount = 0;
      const succeededThreadIdsByEnv = new Map<EnvironmentId, Set<ThreadId>>();
      const removedWorktreePathsByEnv = new Map<EnvironmentId, Array<string>>();

      try {
        for (const thread of dialogSnapshot.threads) {
          const api = readEnvironmentApi(thread.environmentId);
          if (!api) {
            failedCount += 1;
            continue;
          }
          const supportsStorageRpc =
            dialogSnapshot.estimatesByEnvironment.get(thread.environmentId) !== null &&
            dialogSnapshot.estimatesByEnvironment.get(thread.environmentId) !== undefined;

          try {
            await deleteThread(scopeThreadRef(thread.environmentId, thread.id), {
              orphanedWorktreePolicy: "keep",
              skipArchiveRefresh: true,
              ...(supportsStorageRpc && thread.archivedAt !== null
                ? { expectedArchivedAt: thread.archivedAt }
                : {}),
            });
            deletedCount += 1;
            const succeeded = succeededThreadIdsByEnv.get(thread.environmentId) ?? new Set();
            succeeded.add(thread.id);
            succeededThreadIdsByEnv.set(thread.environmentId, succeeded);
          } catch (error) {
            if (isArchiveChangedRefusalError(error)) {
              skippedCount += 1;
            } else {
              failedCount += 1;
              console.warn("Failed to delete archived thread", {
                threadId: thread.id,
                environmentId: thread.environmentId,
                error,
              });
            }
          }

          await waitForArchivedThreadDeleteCommandSlot();
        }

        // Remove orphaned worktrees once upfront choice was enabled, only when
        // every referencing batch thread succeeded and a fresh live + archived
        // ownership check confirms the folder is still unreferenced.
        if (options.deleteOrphanedWorktrees) {
          for (const environmentId of dialogSnapshot.environmentIds) {
            const estimate = dialogSnapshot.estimatesByEnvironment.get(environmentId);
            if (!estimate || estimate.orphanedWorktrees.length === 0) continue;
            const succeededSet = succeededThreadIdsByEnv.get(environmentId);
            if (!succeededSet || succeededSet.size === 0) continue;

            const eligibleWorktrees = estimate.orphanedWorktrees.filter((wt) =>
              wt.threadIds.every((id) => succeededSet.has(id)),
            );
            if (eligibleWorktrees.length === 0) continue;

            const api = readEnvironmentApi(environmentId);
            if (!api) {
              failedWorktreeCount += eligibleWorktrees.length;
              continue;
            }

            // Fail closed if archived thread ownership cannot be verified.
            const freshArchivedSnapshot = await api.orchestration
              .getArchivedShellSnapshot()
              .catch(() => null);
            if (!freshArchivedSnapshot) {
              failedWorktreeCount += eligibleWorktrees.length;
              continue;
            }
            const latestStoreState = useStore.getState();
            const liveThreads = selectThreadsForEnvironment(latestStoreState, environmentId);
            const projectRootById = new Map<string, string>();
            for (const project of selectProjectsAcrossEnvironments(latestStoreState)) {
              if (project.environmentId === environmentId) {
                projectRootById.set(project.id, project.cwd);
              }
            }
            for (const project of freshArchivedSnapshot.projects) {
              projectRootById.set(project.id, project.workspaceRoot);
            }
            const allSurvivingThreads = [
              ...[...liveThreads, ...freshArchivedSnapshot.threads].map((thread) => ({
                ...thread,
                worktreePath: thread.worktreePath ?? projectRootById.get(thread.projectId) ?? null,
              })),
              ...[...projectRootById.entries()].map(([projectId, workspaceRoot]) => ({
                id: `project:${projectId}`,
                worktreePath: workspaceRoot,
              })),
            ];

            let removedAnyInEnv = false;
            for (const worktree of eligibleWorktrees) {
              const blocking = findWorktreeBlockingThreads({
                worktreePath: worktree.worktreePath,
                threads: allSurvivingThreads,
              });
              if (blocking.length > 0) {
                continue;
              }
              try {
                await runGitMutation(
                  queryClient,
                  gitRemoveWorktreeMutationOptions({ environmentId }),
                  {
                    cwd: worktree.projectCwd,
                    path: worktree.worktreePath,
                    force: true,
                    onlyIfUnreferenced: true,
                  },
                );
                removedAnyInEnv = true;
                removedWorktreeCount += 1;
                const removedList = removedWorktreePathsByEnv.get(environmentId) ?? [];
                removedList.push(worktree.worktreePath);
                removedWorktreePathsByEnv.set(environmentId, removedList);
              } catch (error) {
                failedWorktreeCount += 1;
                console.warn("Failed to remove orphaned worktree during bulk archive cleanup", {
                  environmentId,
                  worktreePath: worktree.worktreePath,
                  error,
                });
              }
            }

            if (removedAnyInEnv) {
              await invalidateGitQueries(queryClient, { environmentId });
            }
          }
        }

        // Verify actual disk and database cleanup outcomes per environment.
        const recoveries: Array<OrchestrationMeasureDeletedThreadRecoveryResult> = [];
        let uncoveredEnvironmentCount = 0;

        for (const [environmentId, succeededSet] of succeededThreadIdsByEnv) {
          const estimate = dialogSnapshot.estimatesByEnvironment.get(environmentId);
          const api = readEnvironmentApi(environmentId);
          if (!estimate || !api?.orchestration.measureDeletedThreadRecovery) {
            uncoveredEnvironmentCount += 1;
            continue;
          }
          try {
            const recovery = await api.orchestration.measureDeletedThreadRecovery({
              estimateToken: estimate.estimateToken,
              deletedThreadIds: [...succeededSet],
              removedWorktreePaths: removedWorktreePathsByEnv.get(environmentId) ?? [],
            });
            recoveries.push(recovery);
          } catch {
            uncoveredEnvironmentCount += 1;
          }
        }

        if (deletedCount > 0) {
          toastManager.add(
            stackedThreadToast({
              type: "success",
              title:
                deletedCount === 1
                  ? "Deleted one archived thread"
                  : `Deleted ${deletedCount} archived threads`,
              description: formatArchivedBulkDeleteRecoverySummary({
                days: dialogSnapshot.days,
                recoveries,
                uncoveredEnvironmentCount,
                skippedCount,
                requestedWorktreesRemoved: removedWorktreeCount,
              }),
            }),
          );
          refreshArchivedThreads();
        } else if (skippedCount > 0 && failedCount === 0) {
          toastManager.add(
            stackedThreadToast({
              type: "info",
              title: "No archived threads deleted",
              description: `Skipped ${formatThreadCount(skippedCount)} that changed before deletion.`,
            }),
          );
          refreshArchivedThreads();
        }

        if (failedCount > 0 || failedWorktreeCount > 0) {
          const warningParts: Array<string> = [];
          if (failedCount > 0) {
            warningParts.push(
              failedCount === 1
                ? "1 archived thread couldn't be deleted"
                : `${failedCount} archived threads couldn't be deleted`,
            );
          }
          if (failedWorktreeCount > 0) {
            warningParts.push(
              failedWorktreeCount === 1
                ? "1 orphaned worktree couldn't be removed"
                : `${failedWorktreeCount} orphaned worktrees couldn't be removed`,
            );
          }
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: warningParts.join(" and "),
              description:
                failedWorktreeCount > 0 && failedCount === 0
                  ? "Open Worktree Cleanup in Source Control to inspect remaining folders."
                  : "Some computers may still be reconnecting.",
            }),
          );
        }
      } finally {
        setIsDeletingArchivedThreads(false);
      }
    },
    [
      bulkDeleteDialog,
      deleteThread,
      isDeletingArchivedThreads,
      queryClient,
      refreshArchivedThreads,
    ],
  );

  const deleteArchivedThread = useCallback(
    async (thread: ArchivedThreadItem) => {
      try {
        await confirmAndDeleteThread(scopeThreadRef(thread.environmentId, thread.id), {
          title: thread.title,
        });
        refreshArchivedThreads();
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: "Couldn't delete the thread",
            error,
          }),
        );
      }
    },
    [confirmAndDeleteThread, refreshArchivedThreads],
  );

  const unarchiveArchivedThread = useCallback(
    async (thread: ArchivedThreadItem) => {
      try {
        await unarchiveThread(scopeThreadRef(thread.environmentId, thread.id));
        refreshArchivedThreads();
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: "Couldn't unarchive the thread",
            error,
          }),
        );
      }
    },
    [refreshArchivedThreads, unarchiveThread],
  );

  const handleArchivedThreadContextMenu = useCallback(
    async (thread: ArchivedThreadItem, position: { x: number; y: number }) => {
      const api = readLocalApi();
      if (!api) return;
      const clicked = await api.contextMenu.show(
        [
          { id: "unarchive", label: "Unarchive" },
          { id: "delete", label: "Delete", destructive: true },
        ],
        position,
      );

      if (clicked === "unarchive") {
        await unarchiveArchivedThread(thread);
      } else if (clicked === "delete") {
        await deleteArchivedThread(thread);
      }
    },
    [deleteArchivedThread, unarchiveArchivedThread],
  );

  return (
    <SettingsPageContainer>
      <SettingsPageHeader section="/settings/archived" />
      <SettingsSection place="archived.cleanup">
        <SettingsRow
          place="archived.autoArchive"
          status={
            settings.autoArchiveInactiveThreadsDays === 0
              ? formatAutoArchiveCandidateSummary(inactiveThreadCandidates.length, 0)
              : formatAutoArchiveCandidateSummary(
                  inactiveThreadCandidates.length,
                  settings.autoArchiveInactiveThreadsDays,
                )
          }
          resetAction={
            settings.autoArchiveInactiveThreadsDays !==
            DEFAULT_UNIFIED_SETTINGS.autoArchiveInactiveThreadsDays ? (
              <SettingResetButton
                label="auto-archive inactive threads"
                onClick={() =>
                  updateSettings({
                    autoArchiveInactiveThreadsDays:
                      DEFAULT_UNIFIED_SETTINGS.autoArchiveInactiveThreadsDays,
                  })
                }
              />
            ) : null
          }
          control={
            <Select
              value={String(settings.autoArchiveInactiveThreadsDays)}
              onValueChange={(value) => {
                if (value !== null) {
                  void handleAutoArchiveDaysChange(value);
                }
              }}
            >
              <SelectTrigger className="w-full sm:w-36" aria-label="Auto-archive inactive threads">
                <SelectValue>
                  {formatAutoArchiveDaysLabel(settings.autoArchiveInactiveThreadsDays)}
                </SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {AUTO_ARCHIVE_INACTIVE_THREADS_DAY_OPTIONS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {formatAutoArchiveDaysLabel(days)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          }
        >
          <AutoArchiveCandidatePreview
            groups={inactiveThreadGroups}
            days={autoArchivePreviewDays}
          />
        </SettingsRow>
        <SettingsRow
          place="archived.archiveNow"
          control={
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="h-7 shrink-0 cursor-pointer gap-1.5 px-2.5"
              disabled={inactiveThreadCandidates.length === 0 || isArchivingInactiveThreads}
              onClick={() => void archiveInactiveThreadsNow()}
            >
              {isArchivingInactiveThreads ? (
                <LoaderIcon className="size-3.5 animate-spin" />
              ) : (
                <ArchiveIcon className="size-3.5" />
              )}
              <span>
                {isArchivingInactiveThreads
                  ? "Archiving"
                  : inactiveThreadCandidates.length === 0
                    ? "Nothing to Archive"
                    : `Archive ${formatThreadCount(inactiveThreadCandidates.length)}`}
              </span>
            </Button>
          }
        />
        <SettingsRow
          place="archived.deleteOld"
          status={formatArchivedDeleteRowStatus({
            threadCount: archivedDeleteSelection.threads.length,
            days: archivedThreadDeleteAgeDays,
            isEstimating: isEstimatingRowStorage,
            estimate: aggregatedRowStorageEstimate,
          })}
          control={
            <div className="flex w-full flex-col gap-2 sm:w-auto sm:flex-row sm:items-center sm:justify-end">
              <Select
                value={String(archivedThreadDeleteAgeDays)}
                onValueChange={(value) => {
                  if (value !== null) {
                    handleArchivedThreadDeleteAgeChange(value);
                  }
                }}
              >
                <SelectTrigger className="w-full sm:w-36" aria-label="Archived thread delete age">
                  <SelectValue>
                    {formatArchivedThreadDeleteAgeLabel(archivedThreadDeleteAgeDays)}
                  </SelectValue>
                </SelectTrigger>
                <SelectPopup align="end" alignItemWithTrigger={false}>
                  {ARCHIVED_THREAD_DELETE_AGE_OPTIONS.map((days) => (
                    <SelectItem key={days} value={String(days)}>
                      {formatArchivedThreadDeleteAgeLabel(days)}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
              <Button
                type="button"
                variant="destructive-outline"
                size="sm"
                className="h-7 shrink-0 cursor-pointer gap-1.5 px-2.5"
                disabled={archivedDeleteSelection.threads.length === 0 || isDeletingArchivedThreads}
                onClick={openBulkDeleteDialog}
              >
                {isDeletingArchivedThreads ? (
                  <LoaderIcon className="size-3.5 animate-spin" />
                ) : (
                  <Trash2Icon className="size-3.5" />
                )}
                <span>
                  {isDeletingArchivedThreads
                    ? "Deleting"
                    : archivedDeleteSelection.threads.length === 0
                      ? "Nothing to Delete"
                      : `Delete ${formatThreadCount(archivedDeleteSelection.threads.length)}`}
                </span>
              </Button>
            </div>
          }
        />
      </SettingsSection>
      <ArchivedBulkDeleteDialog
        open={bulkDeleteDialog !== null}
        days={bulkDeleteDialog?.days ?? archivedThreadDeleteAgeDays}
        threadCount={bulkDeleteDialog?.threads.length ?? 0}
        groups={bulkDeleteDialog?.groups ?? []}
        estimate={aggregatedDialogEstimate}
        isEstimating={bulkDeleteDialog?.isEstimatingBase ?? false}
        isMeasuringWorktrees={bulkDeleteDialog?.isMeasuringWorktrees ?? false}
        showEnvironmentNames={(bulkDeleteDialog?.environmentIds.length ?? 0) > 1}
        onCancel={() => setBulkDeleteDialog(null)}
        onConfirm={(options) => void executeBulkDeleteArchivedThreads(options)}
      />
      <ArchivedThreadsSection
        threads={archivedThreads}
        isLoading={isLoadingArchive || isWorkspaceLoading}
        error={archiveError}
        onUnarchive={(thread) => void unarchiveArchivedThread(thread)}
        onDelete={(thread) => void deleteArchivedThread(thread)}
        onContextMenu={(thread, position) => void handleArchivedThreadContextMenu(thread, position)}
      />
    </SettingsPageContainer>
  );
}
