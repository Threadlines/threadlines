import {
  ChevronRightIcon,
  CloudIcon,
  GitPullRequestIcon,
  MonitorIcon,
  RefreshCwIcon,
} from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate, useSearch } from "@tanstack/react-router";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import {
  createContext,
  Fragment,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useShallow } from "zustand/react/shallow";
import {
  AGENT_GIT_SCOPE_DESCRIPTIONS,
  AGENT_GIT_SCOPE_LABELS,
  areAgentGitBlockedScopesEqual,
  formatAgentGitBlockedScopesDescription,
  formatAgentGitBlockedScopesTriggerLabel,
  normalizeAgentGitBlockedScopes,
} from "@threadlines/shared/agentGitGuardrails";
import {
  NEW_WORKTREE_BASE_LABELS,
  PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS,
  SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS,
  SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS,
  SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS,
  SOURCE_CONTROL_WRITING_STYLE_LABELS,
  WORKTREE_SUBMODULES_LABELS,
  placeById,
  type SettingsPlaceId,
} from "@threadlines/shared/appPlaces";
import {
  buildWorkBranchName,
  normalizeBranchPrefix,
  validateCustomGitBinaryPath,
  validateCustomJjBinaryPath,
  validateWorktreesDirectory,
  type CustomBinaryPathPlatform,
  type WorktreesDirectoryPlatform,
} from "@threadlines/shared/git";
import { createModelSelection } from "@threadlines/shared/model";
import { areFilesystemPathsEqual, shortenHomePath } from "@threadlines/shared/path";
import {
  buildSourceControlProjectOverridePatch,
  countSourceControlProjectOverrides,
  getSourceControlProjectOverride,
  isSourceControlProjectOverrideFieldSet,
  resolveEffectiveSourceControlSettings,
} from "@threadlines/shared/serverSettings";
import {
  formatWorktreeAutoCleanupDaysLabel,
  formatWorktreeAutoCleanupSummaryPhrase,
  resolveWorktreeAutoCleanupPreviewDays,
} from "@threadlines/shared/worktreeAutoCleanup";
import { isWorkspacePathAtOrInside } from "@threadlines/shared/worktreeUsage";
import {
  AGENT_GIT_SCOPES,
  ProviderInstanceId,
  type AgentGitScope,
  type AutoCleanupUnusedWorktreesDays,
  type EnvironmentId,
  type GitDiscoveryDetails,
  type ModelSelection,
  type NewWorktreeBaseFrom,
  type ProjectId,
  type PullRequestAutoFixDefaultMode,
  type ServerProvider,
  type SourceControlCloneProtocol,
  type SourceControlDefaultBranchPushPolicy,
  type SourceControlDefaultCommitAction,
  type SourceControlProjectOverride,
  type SourceControlProjectOverrideKey,
  type SourceControlProviderKind,
  type SourceControlDiscoveryResult,
  type SourceControlProviderAccount,
  type SourceControlProviderAuth,
  type SourceControlProviderDiscoveryItem,
  type VcsDriverKind,
  type VcsDiscoveryItem,
  type VcsPreviewWorktreeCleanupResult,
  type VcsRunWorktreeCleanupResult,
  type VcsWorktreeCleanupCandidate,
  type WorktreeSubmodulesMode,
} from "@threadlines/contracts";
import {
  AUTO_CLEANUP_UNUSED_WORKTREES_DAY_OPTIONS,
  DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DAYS,
  DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DELETE_BRANCH,
  DEFAULT_PULL_REQUEST_AUTO_FIX_MAX_ROUNDS,
  DEFAULT_UNIFIED_SETTINGS,
  PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MAX,
  PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MIN,
  type SourceControlWritingStyleMode,
} from "@threadlines/contracts/settings";

import { placeIdFromArrivalHash } from "../../appPlaceLinks";
import {
  type CodeSettingsTab,
  describeProjectScopeOverrides,
  isCodeScopeArrivalSettled,
  presentTabOverrideKeys,
  resolveCodeScopeSource,
  useCodeSettingsScopeStore,
} from "./codeSettingsScope";
import { useComposerDraftStore } from "../../composerDraftStore";
import { readEnvironmentApi } from "../../environmentApi";
import { usePrimaryEnvironmentDescriptor } from "../../environments/primary";
import { usePrimaryEnvironmentId } from "../../environments/primary/context";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import type { SavedEnvironmentConnectionState } from "../../environments/runtime/catalog";
import { useComputerServerSettings } from "../../hooks/useComputerServerSettings";
import { useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { readLocalApi } from "../../localApi";
import {
  resolveAppModelSelectionState,
  resolveSourceControlWriterModelSelectionState,
} from "../../modelSelection";
import { canRunOnComputer } from "../../newThreadDefaults";
import { sortByName } from "../../lib/nameSort";
import { deriveDisplayProviderInstanceEntries } from "../../providerInstances";
import { useServerConfig } from "../../rpc/serverState";
import {
  selectEnvironmentState,
  selectWorkspaceProjectsAcrossEnvironments,
  useStore,
} from "../../store";
import { cn } from "../../lib/utils";
import { Checkbox } from "../ui/checkbox";
import { gitQueryKeys } from "../../lib/gitReactQuery";
import { evictIssueQueriesForEnvironment } from "../../lib/issuesReactQuery";
import { evictPullRequestQueriesForEnvironment } from "../../lib/pullRequestsReactQuery";
import { describeWorktreeRemovalError, formatWorktreePathForDisplay } from "../../worktreeCleanup";
import {
  clearBitbucketCredentials,
  refreshSourceControlDiscovery,
  signOutAzureDevOps,
  signOutSourceControlHost,
  subscribeSourceControlAuthChanges,
  switchGitHubAccount,
  useSourceControlDiscovery,
  useSourceControlSetup,
} from "../../lib/sourceControlDiscoveryState";
import { ProjectFavicon } from "../ProjectFavicon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "../ui/empty";
import {
  Menu,
  MENU_PICK_ITEM_CLASS_NAME,
  MENU_PICK_ITEM_SELECTED_CLASS_NAME,
  MenuCheckboxItem,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Skeleton } from "../ui/skeleton";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import {
  DropdownChevron,
  Select,
  SelectButton,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Switch } from "../ui/switch";
import { DraftTextarea } from "../ui/draft-textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { NewWorktreeBranchPicker } from "./NewWorktreeBranchPicker";
import { useScopeMachines } from "./useScopeMachines";
import {
  ModelSelectionControl,
  TextGenerationModelControl,
  textGenerationInstanceEntries,
} from "./TextGenerationModelControl";
import {
  AzureDevOpsIcon,
  BitbucketIcon,
  GiteaIcon,
  GitHubIcon,
  GitIcon,
  GitLabIcon,
  type Icon,
} from "../Icons";
import { JujutsuIcon } from "../ToolIcons";
import { BuildFilesLimitSelect } from "./BuildFilesLimitSelect";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import {
  SETTINGS_GROUP_ROW_CLASS,
  SettingResetButton,
  SettingsPageContainer,
  SettingsPageHeader,
  SettingsRow,
  SettingsSection,
} from "./settingsLayout";
import {
  SettingsSurfaceContext,
  ShownPlace,
  useSettingsSurface,
  type SettingsSurface,
} from "./settingsPlaceAvailability";
import { CompactVersionAdvisory, useSourceControlToolProgress } from "./CompactVersionAdvisory";
import { IssueTrackersSection } from "./IssueTrackersSection";
import { AzureDevOpsSignInAction, AzureDevOpsSignInStatus } from "./AzureDevOpsSignInAction";
import { GitHubSignInAction, GitHubSignInStatus } from "./GitHubSignInAction";
import { hasUncheckedSignIn, SignInCheckAgainAction } from "./SignInCheckAgainAction";
import {
  AzureDevOpsHostAuthDialog,
  BitbucketCredentialsDialog,
  GiteaHostAuthDialog,
  GitHubHostAuthDialog,
  GitLabHostAuthDialog,
} from "./SourceControlHostAuthDialogs";

const EMPTY_DISCOVERY_RESULT: SourceControlDiscoveryResult = {
  versionControlSystems: [],
  sourceControlProviders: [],
};

/** Section note on a phone, where these settings belong to the paired computer. */
const PAIRED_COMPUTER_NOTE = "Applies to your paired computer.";

const SOURCE_CONTROL_PROVIDER_ICONS: Partial<Record<SourceControlProviderKind, Icon>> = {
  github: GitHubIcon,
  gitlab: GitLabIcon,
  "azure-devops": AzureDevOpsIcon,
  bitbucket: BitbucketIcon,
  gitea: GiteaIcon,
};

const VCS_ICONS: Partial<Record<VcsDriverKind, Icon>> = {
  git: GitIcon,
  jj: JujutsuIcon,
};

const SOURCE_CONTROL_SKELETON_ROWS = ["primary", "secondary"] as const;
const GIT_FETCH_INTERVAL_STEP_SECONDS = 5;

const FETCH_INTERVAL_PRESETS = [
  { value: "0", seconds: 0, label: "Off" },
  { value: "60", seconds: 60, label: "1 minute" },
  { value: "120", seconds: 120, label: "2 minutes" },
  { value: "300", seconds: 300, label: "5 minutes" },
  { value: "900", seconds: 900, label: "15 minutes" },
] as const;

type FetchIntervalSelectValue = (typeof FETCH_INTERVAL_PRESETS)[number]["value"] | "custom";

function fetchIntervalPresetForSeconds(seconds: number): FetchIntervalSelectValue {
  const match = FETCH_INTERVAL_PRESETS.find((preset) => preset.seconds === seconds);
  return match ? match.value : "custom";
}

function fetchIntervalSelectLabel(value: FetchIntervalSelectValue): string {
  const match = FETCH_INTERVAL_PRESETS.find((preset) => preset.value === value);
  return match ? match.label : "Custom";
}

function clampAutoFixMaxRounds(value: number | null): number {
  if (value === null || !Number.isFinite(value)) {
    return DEFAULT_PULL_REQUEST_AUTO_FIX_MAX_ROUNDS;
  }
  return Math.min(
    PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MAX,
    Math.max(PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MIN, Math.round(value)),
  );
}

function formatGitSigningStatus(details: GitDiscoveryDetails): string {
  if (!details.commitSigning) {
    return "Off";
  }
  const format = details.signingFormat?.toLowerCase();
  const label =
    format === "ssh" ? "SSH signing" : format === "x509" ? "X.509 signing" : "GPG signing";
  return details.signingKeyConfigured ? `${label} (key configured)` : label;
}

function formatGitIdentity(details: GitDiscoveryDetails): string {
  if (details.userName && details.userEmail) {
    return `${details.userName} <${details.userEmail}>`;
  }
  return details.userName ?? details.userEmail ?? "Not configured";
}

function durationToSeconds(duration: Duration.Duration): number {
  return Math.round(Duration.toMillis(duration) / 1_000);
}

function normalizeFetchIntervalSeconds(value: number | null): number {
  if (value === null || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.round(value));
}

function optionLabel(value: Option.Option<string>): string | null {
  return Option.getOrNull(value);
}

function isProviderDiscoveryItem(
  item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
): item is SourceControlProviderDiscoveryItem {
  return "auth" in item;
}

/** gh and glab ask the host about each saved sign-in, so being offline leaves it unknown. */
function checksSignInOnline(item: { readonly kind: string }): boolean {
  return item.kind === "github" || item.kind === "gitlab";
}

function isPrimarySourceControlProvider(item: SourceControlProviderDiscoveryItem): boolean {
  if (item.kind === "github") return true;
  if (item.auth.status === "authenticated") return true;
  if (item.auth.accounts?.some((entry) => entry.source === "saved")) return true;
  return (
    item.executable !== undefined && (item.status === "available" || Option.isSome(item.version))
  );
}

function RedactedAccount(props: { readonly account: string | null }) {
  return (
    <RedactedSensitiveText
      value={props.account}
      ariaLabel="Toggle source control account visibility"
      revealTooltip="Click to reveal account"
      hideTooltip="Click to hide account"
    />
  );
}

function itemStatusDot(item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem): string {
  if (item.status !== "available") return "bg-warning";
  if (isProviderDiscoveryItem(item) && item.auth.status !== "authenticated") return "bg-warning";
  return "bg-success";
}

function itemStatusLabel(
  item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem,
  hostAuthSupported: boolean,
  giteaHostAuthSupported: boolean,
  azureDevOpsHostAuthSupported: boolean,
): { readonly label: string; readonly tone: "muted" | "warning" } | null {
  if (isProviderDiscoveryItem(item)) {
    if (item.status !== "available") {
      return Option.isSome(item.version)
        ? { label: "Setup required", tone: "warning" }
        : { label: "Not installed", tone: "muted" };
    }
    const isBitbucketEnvManaged =
      item.kind === "bitbucket" &&
      Boolean(item.auth.accounts?.some((entry) => entry.source === "env"));
    const azureAccounts = item.kind === "azure-devops" ? (item.auth.accounts ?? []) : [];
    const hasAzureEntraSignedIn = azureAccounts.some(
      (entry) => entry.azureAuthMode === "entra" && entry.status === "authenticated",
    );
    const isAzureEnvPatActive = azureAccounts.some((entry) => entry.source === "env");
    const hasInlineHostAuthAction =
      (hostAuthSupported &&
        (item.kind === "github" ||
          item.kind === "gitlab" ||
          (item.kind === "bitbucket" && !isBitbucketEnvManaged))) ||
      (giteaHostAuthSupported && item.kind === "gitea") ||
      (azureDevOpsHostAuthSupported &&
        item.kind === "azure-devops" &&
        !(hasAzureEntraSignedIn && isAzureEnvPatActive));
    if (item.auth.status === "authenticated") {
      return hasInlineHostAuthAction ? null : { label: "Ready", tone: "muted" };
    }
    if (item.kind === "github" || hasInlineHostAuthAction) {
      // Providers with an inline sign-in or configure action omit the trailing status text.
      return null;
    }
    if (item.auth.status === "unauthenticated") {
      return { label: "Not signed in", tone: "warning" };
    }
    return { label: "Status unknown", tone: "muted" };
  }
  return item.status === "available"
    ? { label: "Installed", tone: "muted" }
    : { label: "Not installed", tone: "warning" };
}

function SourceControlItemMark({
  item,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
}) {
  const dotClassName = itemStatusDot(item);
  const Icon = isProviderDiscoveryItem(item)
    ? SOURCE_CONTROL_PROVIDER_ICONS[item.kind]
    : VCS_ICONS[item.kind];

  if (!Icon) {
    return <span className={cn("size-2 shrink-0 rounded-full", dotClassName)} aria-hidden />;
  }

  return (
    <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
      <Icon className="size-4.5 text-foreground/80" aria-hidden />
      <span
        className={cn(
          "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
          dotClassName,
        )}
        aria-hidden
      />
    </span>
  );
}

/** How to install a tool, with its web addresses as links and its commands as code. */
function InstallHint({ text }: { readonly text: string }) {
  return (
    <span>
      {text.split(/(https:\/\/[^\s,)]*[^\s,).]|`[^`]+`)/u).map((part, index) => {
        if (part.startsWith("https://")) {
          return (
            <a
              key={index}
              href={part}
              target="_blank"
              rel="noopener noreferrer"
              className="underline underline-offset-2 hover:text-foreground"
            >
              {part.replace("https://", "")}
            </a>
          );
        }
        return part.startsWith("`") ? (
          <code key={index} className="rounded bg-muted px-1 py-px text-[11px]">
            {part.slice(1, -1)}
          </code>
        ) : (
          part
        );
      })}
    </span>
  );
}

function itemSummary({
  item,
  auth,
  authAccount,
  hostAuthSupported,
  giteaHostAuthSupported,
  azureDevOpsHostAuthSupported,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  readonly auth: SourceControlProviderAuth | null;
  readonly authAccount: string | null;
  readonly hostAuthSupported: boolean;
  readonly giteaHostAuthSupported: boolean;
  readonly azureDevOpsHostAuthSupported: boolean;
}) {
  if (item.status !== "available") {
    return <InstallHint text={item.installHint} />;
  }

  if (auth) {
    const accounts = auth.accounts ?? [];
    if (accounts.length > 0) {
      if (item.kind === "bitbucket" && accounts.some((entry) => entry.source === "env")) {
        return <span>Managed by server environment variables.</span>;
      }
      if (item.kind === "bitbucket") {
        return auth.status === "authenticated" ? (
          <span>Credentials saved on this server.</span>
        ) : (
          <span>Saved Bitbucket credentials need attention.</span>
        );
      }
      if (item.kind === "azure-devops") {
        const entraSignedIn = accounts.some(
          (entry) => entry.azureAuthMode === "entra" && entry.status === "authenticated",
        );
        const envPatEntry = accounts.find((entry) => entry.source === "env");
        const patEntries = accounts.filter(
          (entry) => entry.azureAuthMode === "pat" && entry.source !== "env",
        );
        const authenticatedPatCount = patEntries.filter(
          (entry) => entry.status === "authenticated",
        ).length;
        const activePatCount = patEntries.filter(
          (entry) => entry.status !== "unauthenticated",
        ).length;
        if (entraSignedIn && envPatEntry) {
          return <span>Signed in with Entra ID (environment token active).</span>;
        }
        if (envPatEntry && !entraSignedIn) {
          return envPatEntry.status === "unauthenticated" ? (
            <span>Environment token needs attention.</span>
          ) : (
            <span>Managed by server environment variables.</span>
          );
        }
        if (entraSignedIn && activePatCount > 0) {
          return (
            <span>
              Signed in with Entra ID and {activePatCount}{" "}
              {activePatCount === 1 ? "organization token" : "organization tokens"}.
            </span>
          );
        }
        if (entraSignedIn) {
          return <span>Signed in with Microsoft Entra ID.</span>;
        }
        if (authenticatedPatCount > 0) {
          return (
            <span>
              Signed in to {authenticatedPatCount}{" "}
              {authenticatedPatCount === 1 ? "organization" : "organizations"}.
            </span>
          );
        }
        return <span>Saved organization tokens need attention.</span>;
      }
      const authenticatedEntries = accounts.filter((entry) => entry.status === "authenticated");
      if (authenticatedEntries.length > 0) {
        const distinctHostCount = new Set(
          authenticatedEntries.map((entry) => entry.host.toLowerCase()),
        ).size;
        if (authenticatedEntries.length === distinctHostCount) {
          return (
            <span>
              {distinctHostCount === 1
                ? "Signed in on 1 host."
                : `Signed in on ${distinctHostCount} hosts.`}
            </span>
          );
        }
        return (
          <span>
            Signed in on {distinctHostCount} {distinctHostCount === 1 ? "host" : "hosts"} (
            {authenticatedEntries.length} accounts).
          </span>
        );
      }
      if (checksSignInOnline(item) && auth.status === "unknown") {
        return <span>Your sign-in is still saved. Couldn't check it right now.</span>;
      }
      return <span>Configured hosts need sign-in.</span>;
    }

    if (auth.status === "authenticated") {
      return (
        <>
          <span>Authenticated</span>
          {authAccount ? (
            <>
              <span aria-hidden>as</span>
              <RedactedAccount account={authAccount} />
            </>
          ) : null}
        </>
      );
    }

    if (!item.executable) {
      if (item.kind === "bitbucket" && hostAuthSupported) {
        return (
          <span>
            Configure Bitbucket Cloud with an Atlassian API token or access token to use pull
            requests.
          </span>
        );
      }
      if (item.kind === "gitea" && giteaHostAuthSupported) {
        return (
          <span>
            Sign in with a personal access token for Codeberg, Gitea, or Forgejo to browse
            repositories, pull requests, and issues.
          </span>
        );
      }
      return <InstallHint text={item.installHint} />;
    }

    if (auth.status === "unauthenticated") {
      if (item.kind === "github")
        return <span>Sign in to browse your repositories and use pull requests.</span>;
      if (item.kind === "gitlab" && hostAuthSupported) {
        return (
          <span>
            Sign in with a GitLab personal access token to browse repositories and use merge
            requests.
          </span>
        );
      }
      if (item.kind === "azure-devops" && azureDevOpsHostAuthSupported) {
        return (
          <span>
            Sign in with Microsoft Entra ID or an organization access token to browse repositories
            and use pull requests.
          </span>
        );
      }
      return (
        <span>
          {item.label} is not authenticated on this server. Sign in or configure credentials using
          the <code className="rounded bg-muted px-1 py-px text-[11px]">{item.executable}</code>{" "}
          tool on the server host to enable pull request features.
        </span>
      );
    }
    if (checksSignInOnline(item) && auth.status === "unknown") {
      return <span>{optionLabel(auth.detail) ?? `Couldn't reach ${item.label}.`}</span>;
    }
    return (
      <span>
        Could not verify {item.label}. <InstallHint text={item.installHint} />
      </span>
    );
  }

  if (!isProviderDiscoveryItem(item) && item.kind === "jj") {
    return <span>Ready for local repositories, bookmarks, and workspaces.</span>;
  }

  return <span>Ready for local repositories and worktrees.</span>;
}

function accountEntryKey(entry: SourceControlProviderAccount): string {
  const account = optionLabel(entry.account) ?? "";
  return `${entry.host}:${entry.organization ?? ""}:${account}:${entry.azureAuthMode ?? ""}:${entry.source ?? ""}`;
}

function ProviderAccountList({
  provider,
  accounts,
  hostAuthSupported,
  giteaHostAuthSupported,
  gitHubAccountSwitchSupported,
  azureDevOpsHostAuthSupported,
  githubBrowserRunningHost,
  azureBrowserRunning,
  busyKey,
  onSwitchGitHubAccount,
  onSignOut,
  onDisconnectBitbucket,
}: {
  readonly provider: SourceControlProviderKind;
  readonly accounts: ReadonlyArray<SourceControlProviderAccount>;
  readonly hostAuthSupported: boolean;
  readonly giteaHostAuthSupported: boolean;
  readonly gitHubAccountSwitchSupported: boolean;
  readonly azureDevOpsHostAuthSupported: boolean;
  readonly githubBrowserRunningHost: string | null;
  readonly azureBrowserRunning: boolean;
  readonly busyKey: string | null;
  readonly onSwitchGitHubAccount: (entry: SourceControlProviderAccount) => void;
  readonly onSignOut: (entry: SourceControlProviderAccount) => void;
  readonly onDisconnectBitbucket: () => void;
}) {
  if (accounts.length === 0) return null;

  const hostCounts = new Map<string, number>();
  const hostHasEnv = new Set<string>();
  for (const entry of accounts) {
    const hostKey = entry.host.toLowerCase();
    hostCounts.set(hostKey, (hostCounts.get(hostKey) ?? 0) + 1);
    if (entry.source === "env") {
      hostHasEnv.add(hostKey);
    }
  }

  return (
    <ul className="mt-2 space-y-1.5 pl-7" aria-label="Configured hosts">
      {accounts.map((entry) => {
        const account = optionLabel(entry.account);
        const detail = optionLabel(entry.detail);
        const entryKey = accountEntryKey(entry);
        const hostKey = entry.host.toLowerCase();
        const isMultiAccountGitHubHost =
          provider === "github" && (hostCounts.get(hostKey) ?? 0) > 1;
        const isSwitching = busyKey === `switch:${entryKey}`;
        const isSigningOut = busyKey === `signout:${entryKey}`;
        const isDisconnectingBitbucket = busyKey === "bitbucket";
        const canSwitchGitHubAccount =
          isMultiAccountGitHubHost &&
          gitHubAccountSwitchSupported &&
          entry.status === "authenticated" &&
          entry.active !== true &&
          account !== null &&
          entry.source !== "env" &&
          !hostHasEnv.has(hostKey) &&
          githubBrowserRunningHost?.toLowerCase() !== hostKey;
        const canSignOutAzure =
          provider === "azure-devops" &&
          azureDevOpsHostAuthSupported &&
          !azureBrowserRunning &&
          entry.source !== "env" &&
          ((entry.azureAuthMode === "entra" && account !== null) ||
            (entry.azureAuthMode === "pat" && Boolean(entry.organization)));
        const canSignOutHost =
          (((hostAuthSupported && (provider === "github" || provider === "gitlab")) ||
            (giteaHostAuthSupported && provider === "gitea")) &&
            entry.source !== "env") ||
          canSignOutAzure;
        const canDisconnectBitbucket =
          hostAuthSupported && provider === "bitbucket" && entry.source === "saved";
        const hostDisplay =
          provider === "azure-devops" && entry.organization
            ? `${entry.host}/${entry.organization}`
            : entry.host;
        const signOutAriaLabel =
          provider === "azure-devops"
            ? entry.azureAuthMode === "entra" && account
              ? `Sign out ${account} from Azure CLI`
              : `Sign out of Azure DevOps organization ${entry.organization ?? entry.host}`
            : account
              ? `Sign out ${account} from ${entry.host}`
              : `Sign out of ${entry.host}`;

        return (
          <li
            key={entryKey}
            className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
              <span
                className={cn(
                  "size-1.5 shrink-0 rounded-full",
                  entry.status === "authenticated" ? "bg-success" : "bg-warning",
                )}
                aria-hidden
              />
              <span className="truncate font-mono text-[12px] text-foreground">{hostDisplay}</span>
              {account ? (
                <RedactedAccount account={account} />
              ) : entry.authType === "access-token" ? (
                <span className="text-muted-foreground">Access token</span>
              ) : null}
              {isMultiAccountGitHubHost && entry.active === true ? (
                <span className="text-muted-foreground">Active</span>
              ) : null}
              {provider === "azure-devops" && entry.azureAuthMode === "entra" ? (
                <span className="text-muted-foreground">Entra ID</span>
              ) : provider === "azure-devops" &&
                entry.azureAuthMode === "pat" &&
                entry.source !== "env" ? (
                <span className="text-muted-foreground">Access token</span>
              ) : null}
              {entry.authType === "api-token" ? (
                <span className="text-muted-foreground">API token</span>
              ) : entry.authType === "access-token" && account ? (
                <span className="text-muted-foreground">Access token</span>
              ) : null}
              {entry.source === "env" ? (
                <span className="text-muted-foreground">Environment</span>
              ) : null}
              {entry.status !== "authenticated" && detail ? (
                <span className="text-warning-foreground">{detail}</span>
              ) : null}
            </div>
            {canSwitchGitHubAccount || canSignOutHost || canDisconnectBitbucket ? (
              <div className="flex shrink-0 items-center gap-1">
                {canSwitchGitHubAccount && account ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    disabled={busyKey !== null}
                    aria-label={`Use ${account} on ${entry.host}`}
                    onClick={() => onSwitchGitHubAccount(entry)}
                  >
                    {isSwitching ? "Switching…" : "Use account"}
                  </Button>
                ) : null}
                {canSignOutHost ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    disabled={busyKey !== null}
                    aria-label={signOutAriaLabel}
                    onClick={() => onSignOut(entry)}
                  >
                    {isSigningOut ? "Signing out…" : "Sign out"}
                  </Button>
                ) : canDisconnectBitbucket ? (
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                    disabled={busyKey !== null}
                    aria-label="Disconnect Bitbucket"
                    onClick={onDisconnectBitbucket}
                  >
                    {isDisconnectingBitbucket ? "Disconnecting…" : "Disconnect"}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function DiscoveryItemRow({
  item,
  environmentId,
  hostAuthSupported,
  giteaHostAuthSupported,
  gitHubAccountSwitchSupported,
  azureDevOpsHostAuthSupported,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  readonly environmentId?: EnvironmentId | null;
  readonly hostAuthSupported: boolean;
  readonly giteaHostAuthSupported: boolean;
  readonly gitHubAccountSwitchSupported: boolean;
  readonly azureDevOpsHostAuthSupported: boolean;
}) {
  const { githubAuth, azureAuth } = useSourceControlSetup({ environmentId });
  const [githubDialogOpen, setGitHubDialogOpen] = useState(false);
  const [gitlabDialogOpen, setGitLabDialogOpen] = useState(false);
  const [giteaDialogOpen, setGiteaDialogOpen] = useState(false);
  const [bitbucketDialogOpen, setBitbucketDialogOpen] = useState(false);
  const [azureDialogOpen, setAzureDialogOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const version = optionLabel(item.version);
  const auth = isProviderDiscoveryItem(item) ? item.auth : null;
  const authAccount = auth ? optionLabel(auth.account) : null;
  const accounts = auth?.accounts ?? [];
  const statusLabel = itemStatusLabel(
    item,
    hostAuthSupported,
    giteaHostAuthSupported,
    azureDevOpsHostAuthSupported,
  );
  const githubBrowserRunning =
    isProviderDiscoveryItem(item) &&
    item.kind === "github" &&
    item.status === "available" &&
    githubAuth.status === "running";
  const githubBrowserRunningHost = githubBrowserRunning ? (githubAuth.host ?? "github.com") : null;
  const azureBrowserRunning =
    azureDevOpsHostAuthSupported &&
    isProviderDiscoveryItem(item) &&
    item.kind === "azure-devops" &&
    item.status === "available" &&
    azureAuth?.status === "running";
  // Older servers only sign in to github.com here; any other host just gets
  // a line saying it's under way.
  const githubCodeShown =
    githubBrowserRunning &&
    (hostAuthSupported ||
      (auth?.status !== "authenticated" && githubBrowserRunningHost === "github.com"));
  const signInUnchecked =
    isProviderDiscoveryItem(item) &&
    checksSignInOnline(item) &&
    item.status === "available" &&
    hasUncheckedSignIn(item.auth);
  const showGitHubSignInAction =
    isProviderDiscoveryItem(item) &&
    item.kind === "github" &&
    item.status === "available" &&
    (githubCodeShown || item.auth.status === "unauthenticated");
  const showGitHubHostButton =
    hostAuthSupported &&
    isProviderDiscoveryItem(item) &&
    item.kind === "github" &&
    item.status === "available" &&
    !githubBrowserRunning;
  const showGitLabAuthButton =
    hostAuthSupported &&
    isProviderDiscoveryItem(item) &&
    item.kind === "gitlab" &&
    item.status === "available";
  // A sign-in saved on a host that couldn't be reached counts: signing in there
  // again won't help, so any sign-in from here is for another host.
  const addingHost =
    isProviderDiscoveryItem(item) &&
    (item.auth.status === "authenticated" ||
      (item.auth.status === "unknown" && accounts.some((entry) => entry.status === "unknown")));
  const showGiteaAuthButton =
    giteaHostAuthSupported &&
    isProviderDiscoveryItem(item) &&
    item.kind === "gitea" &&
    item.status === "available";
  const isBitbucketEnvManaged =
    isProviderDiscoveryItem(item) &&
    item.kind === "bitbucket" &&
    accounts.some((entry) => entry.source === "env");
  const isBitbucketSaved =
    isProviderDiscoveryItem(item) &&
    item.kind === "bitbucket" &&
    accounts.some((entry) => entry.source === "saved");
  const showBitbucketConfigButton =
    hostAuthSupported &&
    isProviderDiscoveryItem(item) &&
    item.kind === "bitbucket" &&
    item.status === "available" &&
    !isBitbucketEnvManaged;
  const hasAzureEntraSignedIn =
    isProviderDiscoveryItem(item) &&
    item.kind === "azure-devops" &&
    accounts.some((entry) => entry.azureAuthMode === "entra" && entry.status === "authenticated");
  const isAzureEnvPatActive =
    isProviderDiscoveryItem(item) &&
    item.kind === "azure-devops" &&
    accounts.some((entry) => entry.source === "env");
  const showAzureAuthButton =
    azureDevOpsHostAuthSupported &&
    isProviderDiscoveryItem(item) &&
    item.kind === "azure-devops" &&
    item.status === "available" &&
    !azureBrowserRunning &&
    !(hasAzureEntraSignedIn && isAzureEnvPatActive);

  const hasGitHubCloudSignIn =
    isProviderDiscoveryItem(item) &&
    item.kind === "github" &&
    (accounts.some((entry) => entry.host === "github.com" && entry.status !== "unauthenticated") ||
      (accounts.length === 0 &&
        item.auth.status === "authenticated" &&
        optionLabel(item.auth.host) === "github.com"));

  const hasGitLabCloudSignIn =
    isProviderDiscoveryItem(item) &&
    item.kind === "gitlab" &&
    (accounts.some((entry) => entry.host === "gitlab.com" && entry.status !== "unauthenticated") ||
      (accounts.length === 0 &&
        item.auth.status === "authenticated" &&
        optionLabel(item.auth.host) === "gitlab.com"));

  const handleSwitchGitHubAccount = (entry: SourceControlProviderAccount) => {
    if (!isProviderDiscoveryItem(item) || item.kind !== "github") {
      return;
    }
    const account = optionLabel(entry.account);
    if (!account) {
      return;
    }
    const entryKey = accountEntryKey(entry);
    setBusyKey(`switch:${entryKey}`);
    setActionError(null);
    void switchGitHubAccount({
      environmentId,
      host: entry.host,
      account,
    })
      .catch((cause: unknown) => {
        setActionError(
          cause instanceof Error
            ? cause.message
            : `Could not switch GitHub to ${account} on ${entry.host}.`,
        );
      })
      .finally(() => setBusyKey(null));
  };

  const handleSignOut = (entry: SourceControlProviderAccount) => {
    if (!isProviderDiscoveryItem(item)) {
      return;
    }
    const account = optionLabel(entry.account);
    const entryKey = accountEntryKey(entry);

    if (item.kind === "azure-devops") {
      setBusyKey(`signout:${entryKey}`);
      setActionError(null);
      const request =
        entry.azureAuthMode === "entra" && account
          ? signOutAzureDevOps({ environmentId, mode: "entra", account })
          : entry.azureAuthMode === "pat" && entry.organization
            ? signOutAzureDevOps({
                environmentId,
                mode: "pat",
                organization: entry.organization,
              })
            : null;
      if (!request) {
        setBusyKey(null);
        return;
      }
      void request
        .catch((cause: unknown) => {
          setActionError(
            cause instanceof Error ? cause.message : "Could not sign out of Azure DevOps.",
          );
        })
        .finally(() => setBusyKey(null));
      return;
    }

    if (item.kind !== "github" && item.kind !== "gitlab" && item.kind !== "gitea") {
      return;
    }
    setBusyKey(`signout:${entryKey}`);
    setActionError(null);
    void signOutSourceControlHost({
      environmentId,
      provider: item.kind,
      host: entry.host,
      ...(item.kind === "github" && account ? { account } : {}),
    })
      .catch((cause: unknown) => {
        setActionError(
          cause instanceof Error ? cause.message : `Could not sign out of ${entry.host}.`,
        );
      })
      .finally(() => setBusyKey(null));
  };

  const handleDisconnectBitbucket = () => {
    setBusyKey("bitbucket");
    setActionError(null);
    void clearBitbucketCredentials({ environmentId })
      .catch((cause: unknown) => {
        setActionError(
          cause instanceof Error ? cause.message : "Could not disconnect Bitbucket credentials.",
        );
      })
      .finally(() => setBusyKey(null));
  };

  const savedBitbucketEntry = accounts.find((entry) => entry.source === "saved");
  const initialBitbucketAuthType = savedBitbucketEntry?.authType ?? "api-token";
  const initialBitbucketEmail =
    initialBitbucketAuthType === "api-token"
      ? (optionLabel(savedBitbucketEntry?.account ?? Option.none()) ?? "")
      : "";
  const showAzureCode = azureBrowserRunning && !azureDialogOpen;
  // A sign-in code takes the row's full width, under the name.
  const codeShown = githubCodeShown || showAzureCode;
  const toolJob = useSourceControlToolProgress(
    item.kind === "git" || item.kind === "jj"
      ? item.kind
      : item.kind === "github"
        ? "github-cli"
        : null,
    environmentId,
  );
  // An update says how it goes in the popover that starts it.
  const toolProgress =
    item.versionAdvisory?.actions.length && item.versionAdvisory.status !== "install_available"
      ? null
      : toolJob;
  const stackRowActions = showGitHubSignInAction || signInUnchecked;
  const azureBrowserFailureMessage =
    azureDevOpsHostAuthSupported &&
    isProviderDiscoveryItem(item) &&
    item.kind === "azure-devops" &&
    !azureDialogOpen &&
    azureAuth?.status === "failed" &&
    azureAuth.message
      ? azureAuth.message
      : null;

  return (
    <div className={SETTINGS_GROUP_ROW_CLASS}>
      <div className="px-3.5 py-2.5">
        <div
          className={cn(
            "flex gap-3",
            codeShown
              ? "flex-col"
              : stackRowActions
                ? "flex-col sm:flex-row sm:items-center sm:justify-between"
                : "items-start justify-between sm:items-center",
          )}
        >
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <SourceControlItemMark item={item} />
              <span className="truncate text-[13.5px] font-medium text-foreground">
                {item.label}
              </span>
              {version ? <code className="text-xs text-muted-foreground">{version}</code> : null}
              {item.versionAdvisory && item.versionAdvisory.actions.length > 0 ? (
                <CompactVersionAdvisory
                  advisory={item.versionAdvisory}
                  environmentId={environmentId}
                  label={item.label}
                />
              ) : null}
            </div>
            {toolProgress ? (
              <p
                role={toolProgress.failed ? "alert" : "status"}
                className="text-[12.5px] text-muted-foreground"
              >
                {toolProgress.message}
              </p>
            ) : null}
            {/* How to install it is no help while it installs. */}
            {toolProgress && !toolProgress.failed && item.status !== "available" ? null : (
              <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-[12.5px] text-muted-foreground">
                {itemSummary({
                  item,
                  auth,
                  authAccount,
                  hostAuthSupported,
                  giteaHostAuthSupported,
                  azureDevOpsHostAuthSupported,
                })}
              </p>
            )}
          </div>
          <div
            className={cn(
              "flex shrink-0 flex-wrap items-center gap-2",
              codeShown
                ? "w-full"
                : stackRowActions
                  ? "w-full sm:w-auto sm:justify-end"
                  : "justify-end pt-0.5 sm:pt-0",
            )}
          >
            {isProviderDiscoveryItem(item) &&
            item.kind === "github" &&
            item.auth.status === "authenticated" ? (
              <GitHubSignInStatus environmentId={environmentId} />
            ) : null}
            {isProviderDiscoveryItem(item) &&
            item.kind === "azure-devops" &&
            azureDevOpsHostAuthSupported &&
            item.auth.status === "authenticated" ? (
              <AzureDevOpsSignInStatus environmentId={environmentId} />
            ) : null}
            {showGitHubSignInAction ? (
              <GitHubSignInAction
                key={environmentId ?? "primary"}
                environmentId={environmentId}
                host={
                  githubBrowserRunning && hostAuthSupported
                    ? (githubAuth.host ?? undefined)
                    : undefined
                }
              />
            ) : null}
            {showAzureCode ? (
              <AzureDevOpsSignInAction
                key={`azure:${environmentId ?? "primary"}`}
                environmentId={environmentId}
              />
            ) : null}
            {signInUnchecked && !githubCodeShown ? (
              <SignInCheckAgainAction service={item.label} environmentId={environmentId} />
            ) : null}
            {showGitHubHostButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={
                  addingHost ? "Add GitHub host" : "Sign in to GitHub Enterprise or with a token"
                }
                onClick={() => {
                  setActionError(null);
                  setGitHubDialogOpen(true);
                }}
              >
                {addingHost ? "Add host" : "Other host"}
              </Button>
            ) : null}
            {showGitLabAuthButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={addingHost ? "Add GitLab host" : "Sign in to GitLab"}
                onClick={() => {
                  setActionError(null);
                  setGitLabDialogOpen(true);
                }}
              >
                {addingHost ? "Add host" : "Sign in"}
              </Button>
            ) : null}
            {showAzureAuthButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={
                  hasAzureEntraSignedIn
                    ? "Add Azure DevOps organization token"
                    : "Sign in to Azure DevOps"
                }
                onClick={() => {
                  setActionError(null);
                  setAzureDialogOpen(true);
                }}
              >
                {hasAzureEntraSignedIn ? "Add organization" : "Sign in"}
              </Button>
            ) : null}
            {showGiteaAuthButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={
                  item.auth.status === "authenticated"
                    ? "Add Gitea / Forgejo host"
                    : "Sign in to Gitea / Forgejo"
                }
                onClick={() => {
                  setActionError(null);
                  setGiteaDialogOpen(true);
                }}
              >
                {item.auth.status === "authenticated" ? "Add host" : "Sign in"}
              </Button>
            ) : null}
            {showBitbucketConfigButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={
                  isBitbucketSaved ? "Update Bitbucket credentials" : "Configure Bitbucket"
                }
                onClick={() => {
                  setActionError(null);
                  setBitbucketDialogOpen(true);
                }}
              >
                {isBitbucketSaved ? "Update" : "Configure"}
              </Button>
            ) : null}
            {statusLabel ? (
              <span
                className={cn(
                  "whitespace-nowrap text-xs",
                  statusLabel.tone === "warning"
                    ? "text-warning-foreground"
                    : "text-muted-foreground",
                )}
              >
                {statusLabel.label}
              </span>
            ) : null}
          </div>
        </div>
        {isProviderDiscoveryItem(item) && accounts.length > 0 ? (
          <ProviderAccountList
            provider={item.kind}
            accounts={accounts}
            hostAuthSupported={hostAuthSupported}
            giteaHostAuthSupported={giteaHostAuthSupported}
            gitHubAccountSwitchSupported={gitHubAccountSwitchSupported}
            azureDevOpsHostAuthSupported={azureDevOpsHostAuthSupported}
            githubBrowserRunningHost={githubBrowserRunningHost}
            azureBrowserRunning={azureBrowserRunning}
            busyKey={busyKey}
            onSwitchGitHubAccount={handleSwitchGitHubAccount}
            onSignOut={handleSignOut}
            onDisconnectBitbucket={handleDisconnectBitbucket}
          />
        ) : null}
        {actionError ? (
          <p role="alert" className="mt-1.5 pl-7 text-xs text-destructive-foreground">
            {actionError}
          </p>
        ) : azureBrowserFailureMessage ? (
          <p role="alert" className="mt-1.5 pl-7 text-xs text-warning-foreground">
            {azureBrowserFailureMessage}
          </p>
        ) : null}
      </div>
      {isProviderDiscoveryItem(item) && item.kind === "github" && hostAuthSupported ? (
        <GitHubHostAuthDialog
          open={githubDialogOpen}
          onOpenChange={setGitHubDialogOpen}
          environmentId={environmentId}
          defaultHost={addingHost && hasGitHubCloudSignIn ? "" : "github.com"}
          isAddingHost={addingHost}
        />
      ) : null}
      {isProviderDiscoveryItem(item) && item.kind === "gitlab" && hostAuthSupported ? (
        <GitLabHostAuthDialog
          open={gitlabDialogOpen}
          onOpenChange={setGitLabDialogOpen}
          environmentId={environmentId}
          defaultHost={addingHost && hasGitLabCloudSignIn ? "" : "gitlab.com"}
          isAddingHost={addingHost}
        />
      ) : null}
      {isProviderDiscoveryItem(item) && item.kind === "gitea" && giteaHostAuthSupported ? (
        <GiteaHostAuthDialog
          open={giteaDialogOpen}
          onOpenChange={setGiteaDialogOpen}
          environmentId={environmentId}
          isAddingHost={item.auth.status === "authenticated"}
        />
      ) : null}
      {isProviderDiscoveryItem(item) && item.kind === "bitbucket" && hostAuthSupported ? (
        <BitbucketCredentialsDialog
          open={bitbucketDialogOpen}
          onOpenChange={setBitbucketDialogOpen}
          environmentId={environmentId}
          initialAuthType={initialBitbucketAuthType}
          initialEmail={initialBitbucketEmail}
          isUpdating={isBitbucketSaved}
        />
      ) : null}
      {isProviderDiscoveryItem(item) &&
      item.kind === "azure-devops" &&
      azureDevOpsHostAuthSupported ? (
        <AzureDevOpsHostAuthDialog
          open={azureDialogOpen}
          onOpenChange={setAzureDialogOpen}
          environmentId={environmentId}
          hasEntraSignedIn={hasAzureEntraSignedIn}
          isEnvPatActive={isAzureEnvPatActive}
        />
      ) : null}
    </div>
  );
}

/**
 * Which computer's `ServerSettings` Source Control rows read and write.
 * Defaults to `null` (primary / active computer) so Settings Search live rows
 * work with zero props outside `SourceControlSettingsPanel`.
 */
const SourceControlSettingsEnvironmentContext = createContext<EnvironmentId | null>(null);

function useScopedSourceControlServerSettings() {
  const environmentId = useContext(SourceControlSettingsEnvironmentContext);
  return useComputerServerSettings(environmentId);
}

/**
 * How often Git checks remote branches in the background (Settings › Source
 * Control › Version control), with presets plus a custom seconds fallback.
 */
export function FetchIntervalRow() {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const automaticGitFetchInterval = settings.automaticGitFetchInterval;
  const automaticGitFetchIntervalSeconds = durationToSeconds(automaticGitFetchInterval);
  const defaultAutomaticGitFetchIntervalSeconds = durationToSeconds(
    DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
  );
  const presetValue = fetchIntervalPresetForSeconds(automaticGitFetchIntervalSeconds);
  const [customSelected, setCustomSelected] = useState(presetValue === "custom");
  const effectiveSelectValue: FetchIntervalSelectValue =
    presetValue === "custom" || customSelected ? "custom" : presetValue;

  return (
    <SettingsRow
      place="sourceControl.fetchInterval"
      resetAction={
        isConfigReady &&
        automaticGitFetchIntervalSeconds !== defaultAutomaticGitFetchIntervalSeconds ? (
          <SettingResetButton
            label="fetch interval"
            onClick={() => {
              setCustomSelected(false);
              updateSettings({
                automaticGitFetchInterval: DEFAULT_UNIFIED_SETTINGS.automaticGitFetchInterval,
              });
            }}
          />
        ) : null
      }
      control={
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:justify-end">
          <Select
            disabled={!isConfigReady}
            value={effectiveSelectValue}
            onValueChange={(value) => {
              if (value === "custom") {
                setCustomSelected(true);
                return;
              }
              const preset = FETCH_INTERVAL_PRESETS.find((entry) => entry.value === value);
              if (!preset) return;
              setCustomSelected(false);
              updateSettings({
                automaticGitFetchInterval: Duration.seconds(preset.seconds),
              });
            }}
          >
            <SelectTrigger
              className={effectiveSelectValue === "custom" ? "w-full sm:w-28" : "w-full sm:w-44"}
              aria-label="Fetch interval"
            >
              <SelectValue>{fetchIntervalSelectLabel(effectiveSelectValue)}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {FETCH_INTERVAL_PRESETS.map((preset) => (
                <SelectItem key={preset.value} value={preset.value}>
                  {preset.label}
                </SelectItem>
              ))}
              <SelectItem value="custom">Custom</SelectItem>
            </SelectPopup>
          </Select>
          {effectiveSelectValue === "custom" ? (
            <div className="flex items-center gap-1.5">
              <NumberField
                disabled={!isConfigReady}
                value={automaticGitFetchIntervalSeconds}
                min={0}
                step={GIT_FETCH_INTERVAL_STEP_SECONDS}
                size="sm"
                className="w-36"
                onValueChange={(value) =>
                  updateSettings({
                    automaticGitFetchInterval: Duration.seconds(
                      normalizeFetchIntervalSeconds(value),
                    ),
                  })
                }
              >
                <NumberFieldGroup>
                  <NumberFieldDecrement aria-label="Decrease fetch interval" />
                  <NumberFieldInput aria-label="Automatic Git fetch interval in seconds" />
                  <NumberFieldIncrement aria-label="Increase fetch interval" />
                </NumberFieldGroup>
              </NumberField>
              <span className="text-xs text-muted-foreground">seconds</span>
            </div>
          ) : null}
        </div>
      }
    />
  );
}

export function GitBinaryPathRow() {
  const { settings, descriptor, environmentId, isConfigReady, updateSettingsAndPersist } =
    useScopedSourceControlServerSettings();
  const gitBinaryPath = settings.gitBinaryPath;
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const binaryPlatform: CustomBinaryPathPlatform =
    descriptor?.platform.os === "windows"
      ? "windows"
      : descriptor?.platform.os === "darwin" || descriptor?.platform.os === "linux"
        ? "posix"
        : "any";

  const commitPath = (next: string) => {
    if (!isConfigReady) return;
    const trimmed = next.trim();
    const invalidReason = validateCustomGitBinaryPath(trimmed, binaryPlatform);
    if (invalidReason !== null) {
      setValidationError(invalidReason);
      return;
    }
    setValidationError(null);
    if (trimmed === gitBinaryPath) return;
    setIsSaving(true);
    void updateSettingsAndPersist({ gitBinaryPath: trimmed }, { optimistic: false })
      .then(() => {
        setValidationError(null);
        return refreshSourceControlDiscovery({ environmentId, force: true });
      })
      .catch((error: unknown) => {
        setValidationError(
          error instanceof Error ? error.message : "Could not save Git binary path.",
        );
      })
      .finally(() => {
        setIsSaving(false);
      });
  };

  return (
    <SettingsRow
      place="sourceControl.gitBinaryPath"
      status={
        validationError ? (
          <span className="text-destructive-foreground">{validationError}</span>
        ) : null
      }
      resetAction={
        isConfigReady && gitBinaryPath.length > 0 ? (
          <SettingResetButton label="Git binary path" onClick={() => commitPath("")} />
        ) : null
      }
      control={
        <DraftInput
          key={environmentId ?? "primary"}
          size="sm"
          className="w-full font-mono text-xs sm:w-56"
          value={gitBinaryPath}
          placeholder="git"
          spellCheck={false}
          aria-label="Git binary path"
          disabled={!isConfigReady || isSaving}
          onCommit={commitPath}
        />
      }
    />
  );
}

function GitDetailsDisclosure({
  gitDetails,
}: {
  readonly gitDetails: GitDiscoveryDetails | undefined;
}) {
  const { settings } = useScopedSourceControlServerSettings();
  const gitBinaryPath = settings.gitBinaryPath;
  const hash = useLocation({ select: (location) => location.hash });
  const arrivedAtBinaryPath = placeIdFromArrivalHash(hash) === "sourceControl.gitBinaryPath";
  const [userExpanded, setUserExpanded] = useState<{
    readonly hash: string;
    readonly open: boolean;
  } | null>(null);

  const open =
    userExpanded !== null && (!arrivedAtBinaryPath || userExpanded.hash === hash)
      ? userExpanded.open
      : gitBinaryPath.length > 0 || arrivedAtBinaryPath;

  const summaryHint =
    gitBinaryPath.length > 0
      ? gitBinaryPath
      : gitDetails?.userName
        ? gitDetails.userName
        : (gitDetails?.resolvedBinaryPath ?? null);

  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setUserExpanded({ hash, open: !open })}
        className={cn(
          SETTINGS_GROUP_ROW_CLASS,
          "flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40 focus-ring",
        )}
      >
        <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-foreground">
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
            aria-hidden
          />
          <span className="shrink-0">Git details</span>
          {summaryHint ? (
            <span className="truncate font-normal text-muted-foreground">{summaryHint}</span>
          ) : null}
        </span>
      </button>
      <div hidden={!open} className={SETTINGS_GROUP_ROW_CLASS}>
        {gitDetails ? (
          <div className={cn(SETTINGS_GROUP_ROW_CLASS, "px-3.5 py-2.5")}>
            <dl className="grid gap-1.5 text-[12.5px]">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                <dt className="text-muted-foreground">Identity</dt>
                <dd className="min-w-0 truncate text-foreground">
                  {formatGitIdentity(gitDetails)}
                </dd>
              </div>
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                <dt className="text-muted-foreground">Commit signing</dt>
                <dd className="text-foreground">{formatGitSigningStatus(gitDetails)}</dd>
              </div>
              {gitDetails.resolvedBinaryPath ? (
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
                  <dt className="text-muted-foreground">Resolved binary</dt>
                  <dd className="min-w-0 truncate font-mono text-[11.5px] text-foreground">
                    {gitDetails.resolvedBinaryPath}
                  </dd>
                </div>
              ) : null}
            </dl>
          </div>
        ) : null}
        <GitBinaryPathRow />
      </div>
    </>
  );
}

export function JjBinaryPathRow() {
  const { settings, descriptor, environmentId, isConfigReady, updateSettingsAndPersist } =
    useScopedSourceControlServerSettings();
  const jjBinaryPath = settings.jjBinaryPath;
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);

  const binaryPlatform: CustomBinaryPathPlatform =
    descriptor?.platform.os === "windows"
      ? "windows"
      : descriptor?.platform.os === "darwin" || descriptor?.platform.os === "linux"
        ? "posix"
        : "any";

  const commitPath = (next: string) => {
    if (!isConfigReady) return;
    const trimmed = next.trim();
    const invalidReason = validateCustomJjBinaryPath(trimmed, binaryPlatform);
    if (invalidReason !== null) {
      setValidationError(invalidReason);
      return;
    }
    setValidationError(null);
    if (trimmed === jjBinaryPath) return;
    setIsSaving(true);
    void updateSettingsAndPersist({ jjBinaryPath: trimmed }, { optimistic: false })
      .then(() => {
        setValidationError(null);
        return refreshSourceControlDiscovery({ environmentId, force: true });
      })
      .catch((error: unknown) => {
        setValidationError(
          error instanceof Error ? error.message : "Could not save Jujutsu binary path.",
        );
      })
      .finally(() => {
        setIsSaving(false);
      });
  };

  return (
    <SettingsRow
      place="sourceControl.jjBinaryPath"
      status={
        validationError ? (
          <span className="text-destructive-foreground">{validationError}</span>
        ) : null
      }
      resetAction={
        isConfigReady && jjBinaryPath.length > 0 ? (
          <SettingResetButton label="Jujutsu binary path" onClick={() => commitPath("")} />
        ) : null
      }
      control={
        <DraftInput
          key={environmentId ?? "primary"}
          size="sm"
          className="w-full font-mono text-xs sm:w-56"
          value={jjBinaryPath}
          placeholder="jj"
          spellCheck={false}
          aria-label="Jujutsu binary path"
          disabled={!isConfigReady || isSaving}
          onCommit={commitPath}
        />
      }
    />
  );
}

function JjDetailsDisclosure({ jjItem }: { readonly jjItem: VcsDiscoveryItem | undefined }) {
  const { settings, descriptor, isPrimaryBackend } = useScopedSourceControlServerSettings();
  const jjBinaryPath = settings.jjBinaryPath;
  const hash = useLocation({ select: (location) => location.hash });
  const arrivedAtBinaryPath = placeIdFromArrivalHash(hash) === "sourceControl.jjBinaryPath";
  const [userExpanded, setUserExpanded] = useState<{
    readonly hash: string;
    readonly open: boolean;
  } | null>(null);

  const open =
    userExpanded !== null && (!arrivedAtBinaryPath || userExpanded.hash === hash)
      ? userExpanded.open
      : jjBinaryPath.length > 0 || arrivedAtBinaryPath;

  const summaryHint =
    jjBinaryPath.length > 0
      ? jjBinaryPath
      : jjItem?.executable && jjItem.executable !== "jj"
        ? jjItem.executable
        : null;

  const content = (
    <>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setUserExpanded({ hash, open: !open })}
        className={cn(
          SETTINGS_GROUP_ROW_CLASS,
          "flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40 focus-ring",
        )}
      >
        <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-foreground">
          <ChevronRightIcon
            className={cn(
              "size-3.5 shrink-0 text-muted-foreground transition-transform",
              open && "rotate-90",
            )}
            aria-hidden
          />
          <span className="shrink-0">Jujutsu details</span>
          {summaryHint ? (
            <span className="truncate font-normal text-muted-foreground">{summaryHint}</span>
          ) : null}
        </span>
      </button>
      <div hidden={!open} className={SETTINGS_GROUP_ROW_CLASS}>
        <JjBinaryPathRow />
      </div>
    </>
  );

  if (isPrimaryBackend) {
    return <ShownPlace place="sourceControl.jjBinaryPath">{content}</ShownPlace>;
  }
  return descriptor?.capabilities.vcsJujutsu === true ? content : null;
}

export function FetchPruneRow() {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const gitFetchPrune = settings.gitFetchPrune;
  return (
    <SettingsRow
      place="sourceControl.fetchPrune"
      resetAction={
        isConfigReady && gitFetchPrune !== DEFAULT_UNIFIED_SETTINGS.gitFetchPrune ? (
          <SettingResetButton
            label="prune deleted remote branches"
            onClick={() =>
              updateSettings({ gitFetchPrune: DEFAULT_UNIFIED_SETTINGS.gitFetchPrune })
            }
          />
        ) : null
      }
      control={
        <Switch
          disabled={!isConfigReady}
          checked={gitFetchPrune}
          onCheckedChange={(checked) => updateSettings({ gitFetchPrune: Boolean(checked) })}
          aria-label="Prune deleted remote branches"
        />
      }
    />
  );
}

const REMOTE_PROTOCOL_OPTIONS: ReadonlyArray<{
  readonly value: SourceControlCloneProtocol;
  readonly label: string;
}> = [
  { value: "auto", label: SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS.auto },
  { value: "ssh", label: SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS.ssh },
  { value: "https", label: SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS.https },
];

export function RemoteProtocolRow() {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const protocol = settings.sourceControlRemoteProtocol;
  return (
    <SettingsRow
      place="sourceControl.remoteProtocol"
      resetAction={
        isConfigReady && protocol !== DEFAULT_UNIFIED_SETTINGS.sourceControlRemoteProtocol ? (
          <SettingResetButton
            label="preferred remote protocol"
            onClick={() =>
              updateSettings({
                sourceControlRemoteProtocol: DEFAULT_UNIFIED_SETTINGS.sourceControlRemoteProtocol,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          disabled={!isConfigReady}
          value={protocol}
          onValueChange={(value) => {
            if (value === "auto" || value === "ssh" || value === "https") {
              updateSettings({ sourceControlRemoteProtocol: value });
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-44" aria-label="Preferred remote protocol">
            <SelectValue>{SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS[protocol]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {REMOTE_PROTOCOL_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const DEVICE_ONLY_SOURCE_CONTROL_PLACES = new Set<string>([
  "sourceControl.panel",
  "sourceControl.openPanelByDefault",
]);

const COMPUTER_ONLY_SOURCE_CONTROL_PLACES = new Set<string>([
  "sourceControl.versionControl",
  "sourceControl.gitBinaryPath",
  "sourceControl.jjBinaryPath",
  "sourceControl.fetchInterval",
  "sourceControl.fetchPrune",
  "sourceControl.remoteProtocol",
  "sourceControl.worktreesDirectory",
  "sourceControl.worktreeStorage",
  "sourceControl.rebuildDependencies",
  "sourceControl.buildFilesLimit",
  "sourceControl.autoCleanupWorktrees",
  "sourceControl.autoCleanupWorktreesDeleteBranch",
  "sourceControl.providers",
  "sourceControl.issueTrackers",
  "worktrees.cleanup",
]);

function ProjectOverrideBadge() {
  return (
    <Badge size="sm" variant="outline" className="shrink-0">
      This project
    </Badge>
  );
}

function isProjectFieldOverridden(
  settings: Parameters<typeof getSourceControlProjectOverride>[0],
  projectId: ProjectId | null,
  key: SourceControlProjectOverrideKey,
): boolean {
  return isSourceControlProjectOverrideFieldSet(
    getSourceControlProjectOverride(settings, projectId),
    key,
  );
}

function ProjectSettingResetButton({
  label,
  onClick,
}: {
  readonly label: string;
  readonly onClick: () => void;
}) {
  return (
    <SettingResetButton
      label={label}
      tooltip="Reset to computer default"
      ariaLabel={`Reset ${label} to computer default`}
      onClick={onClick}
    />
  );
}

const DEFAULT_COMMIT_ACTION_OPTIONS: ReadonlyArray<{
  readonly value: SourceControlDefaultCommitAction;
  readonly label: string;
}> = [
  { value: "commit_push", label: SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS.commit_push },
  { value: "commit", label: SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS.commit },
];

export function DefaultCommitActionRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const action = effective.defaultCommitAction;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "defaultCommitAction");
  return (
    <SettingsRow
      place="sourceControl.defaultCommitAction"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="default commit action"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["defaultCommitAction"],
                  }),
                )
              }
            />
          ) : null
        ) : action !== DEFAULT_UNIFIED_SETTINGS.sourceControlDefaultCommitAction ? (
          <SettingResetButton
            label="default commit action"
            onClick={() =>
              updateSettings({
                sourceControlDefaultCommitAction:
                  DEFAULT_UNIFIED_SETTINGS.sourceControlDefaultCommitAction,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          disabled={!isConfigReady}
          value={action}
          onValueChange={(value) => {
            if (value === "commit_push" || value === "commit") {
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    defaultCommitAction: value,
                  }),
                );
              } else {
                updateSettings({ sourceControlDefaultCommitAction: value });
              }
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-48" aria-label="Default commit action">
            <SelectValue>{SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS[action]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {DEFAULT_COMMIT_ACTION_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

const DEFAULT_BRANCH_PUSH_POLICY_OPTIONS: ReadonlyArray<{
  readonly value: SourceControlDefaultBranchPushPolicy;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "ask",
    label: SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS.ask,
    description:
      "Asks before pushing or committing and pushing directly on the repository's default branch.",
  },
  {
    value: "feature_branch",
    label: SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS.feature_branch,
    description:
      "Automatically creates a feature branch when pushing, committing and pushing, or opening a PR from the default branch.",
  },
  {
    value: "allow",
    label: SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS.allow,
    description:
      "Pushes directly on the default branch without asking. Opening a pull request from the default branch still prompts for a feature branch.",
  },
];

export function DefaultBranchPushPolicyRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const policy = effective.defaultBranchPushPolicy;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "defaultBranchPushPolicy");
  const selected =
    DEFAULT_BRANCH_PUSH_POLICY_OPTIONS.find((option) => option.value === policy) ??
    DEFAULT_BRANCH_PUSH_POLICY_OPTIONS[0]!;
  return (
    <SettingsRow
      place="sourceControl.defaultBranchPushPolicy"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      description={selected.description}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="pushes to the default branch"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["defaultBranchPushPolicy"],
                  }),
                )
              }
            />
          ) : null
        ) : policy !== DEFAULT_UNIFIED_SETTINGS.sourceControlDefaultBranchPushPolicy ? (
          <SettingResetButton
            label="pushes to the default branch"
            onClick={() =>
              updateSettings({
                sourceControlDefaultBranchPushPolicy:
                  DEFAULT_UNIFIED_SETTINGS.sourceControlDefaultBranchPushPolicy,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          disabled={!isConfigReady}
          value={policy}
          onValueChange={(value) => {
            if (value === "ask" || value === "feature_branch" || value === "allow") {
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    defaultBranchPushPolicy: value,
                  }),
                );
              } else {
                updateSettings({ sourceControlDefaultBranchPushPolicy: value });
              }
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-48" aria-label="Pushes to the default branch">
            <SelectValue>{selected.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {DEFAULT_BRANCH_PUSH_POLICY_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function BranchPrefixRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, environmentId, isConfigReady, updateSettings } =
    useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const branchPrefix = effective.branchPrefix;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "branchPrefix");
  const normalized = normalizeBranchPrefix(branchPrefix);

  return (
    <SettingsRow
      place="sourceControl.branchPrefix"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      status={
        normalized.length > 0 ? (
          <span>
            Example:{" "}
            <code className="font-mono text-[11px] text-foreground">
              {buildWorkBranchName("feat/add-login", normalized)}
            </code>
          </span>
        ) : null
      }
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="branch prefix"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, { clear: ["branchPrefix"] }),
                )
              }
            />
          ) : null
        ) : branchPrefix.length > 0 ? (
          <SettingResetButton
            label="branch prefix"
            onClick={() => updateSettings({ sourceControlBranchPrefix: "" })}
          />
        ) : null
      }
      control={
        <DraftInput
          key={`${environmentId ?? "primary"}:${projectId ?? "computer"}`}
          size="sm"
          className="w-full font-mono text-xs sm:w-48"
          value={branchPrefix}
          placeholder="e.g. will/"
          spellCheck={false}
          aria-label="Branch prefix"
          disabled={!isConfigReady}
          onCommit={(next) => {
            const cleaned = next.trim();
            if (cleaned !== branchPrefix) {
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, { branchPrefix: cleaned }),
                );
              } else {
                updateSettings({ sourceControlBranchPrefix: cleaned });
              }
            }
          }}
        />
      }
    />
  );
}

export function AutoNameWorktreeBranchesRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const enabled = effective.autoNameWorktreeBranches;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "autoNameWorktreeBranches");
  return (
    <SettingsRow
      place="sourceControl.autoNameWorktreeBranches"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="auto-name worktree branches"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["autoNameWorktreeBranches"],
                  }),
                )
              }
            />
          ) : null
        ) : enabled !== DEFAULT_UNIFIED_SETTINGS.sourceControlAutoNameWorktreeBranches ? (
          <SettingResetButton
            label="auto-name worktree branches"
            onClick={() =>
              updateSettings({
                sourceControlAutoNameWorktreeBranches:
                  DEFAULT_UNIFIED_SETTINGS.sourceControlAutoNameWorktreeBranches,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          disabled={!isConfigReady}
          checked={enabled}
          onCheckedChange={(checked) => {
            const next = Boolean(checked);
            if (projectId !== null) {
              updateSettings(
                buildSourceControlProjectOverridePatch(projectId, {
                  autoNameWorktreeBranches: next,
                }),
              );
            } else {
              updateSettings({ sourceControlAutoNameWorktreeBranches: next });
            }
          }}
          aria-label="Auto-name worktree branches"
        />
      }
    />
  );
}

const PROJECT_NEW_WORKTREE_BASE_OPTIONS = [
  {
    value: "default",
    label: NEW_WORKTREE_BASE_LABELS.default,
    description: "Each new worktree starts from this project's default branch, usually main.",
  },
  {
    value: "current",
    label: NEW_WORKTREE_BASE_LABELS.current,
    description: "Each new worktree starts from the branch this project folder is on.",
  },
  {
    value: "named",
    label: NEW_WORKTREE_BASE_LABELS.named,
    description:
      "Each new worktree starts from this branch, or the default branch where it's missing.",
  },
] as const satisfies ReadonlyArray<{
  readonly value: NewWorktreeBaseFrom;
  readonly label: string;
  readonly description: string;
}>;

function ProjectNewWorktreeBaseRow({ projectId }: { readonly projectId: ProjectId }) {
  const { settings, environmentId, isConfigReady, updateSettings } =
    useScopedSourceControlServerSettings();
  const [branchPickerOpen, setBranchPickerOpen] = useState(false);
  const base = resolveEffectiveSourceControlSettings(settings, projectId).newWorktreeBase;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "newWorktreeBase");
  const selected =
    PROJECT_NEW_WORKTREE_BASE_OPTIONS.find((option) => option.value === base.from) ??
    PROJECT_NEW_WORKTREE_BASE_OPTIONS[0];
  return (
    <SettingsRow
      place="threads.worktreesFrom"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      description={
        base.from === "named" && base.branch.length === 0
          ? "Pick a branch. Until you do, new worktrees start from the default branch."
          : selected.description
      }
      resetAction={
        isConfigReady && isOverridden ? (
          <ProjectSettingResetButton
            label="new worktrees from"
            onClick={() =>
              updateSettings(
                buildSourceControlProjectOverridePatch(projectId, { clear: ["newWorktreeBase"] }),
              )
            }
          />
        ) : null
      }
      control={
        <>
          {base.from === "named" ? (
            <NewWorktreeBranchPicker
              className="w-full sm:w-44"
              environmentId={environmentId}
              projectId={projectId}
              disabled={!isConfigReady}
              value={base.branch}
              open={branchPickerOpen}
              onOpenChange={setBranchPickerOpen}
              onChange={(branch) => {
                if (!isConfigReady) return;
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    newWorktreeBase: { ...base, branch },
                  }),
                );
              }}
            />
          ) : null}
          <Select
            disabled={!isConfigReady}
            value={base.from}
            onValueChange={(value) => {
              const option = PROJECT_NEW_WORKTREE_BASE_OPTIONS.find(
                (entry) => entry.value === value,
              );
              if (!option) return;
              updateSettings(
                buildSourceControlProjectOverridePatch(projectId, {
                  newWorktreeBase: { ...base, from: option.value },
                }),
              );
              if (option.value === "named" && base.branch.length === 0) {
                setBranchPickerOpen(true);
              }
            }}
          >
            <SelectTrigger className="w-full sm:w-48" aria-label="New worktrees start from">
              <SelectValue>{selected.label}</SelectValue>
            </SelectTrigger>
            <SelectPopup align="end" alignItemWithTrigger={false}>
              {PROJECT_NEW_WORKTREE_BASE_OPTIONS.map((option) => (
                <SelectItem key={option.value} value={option.value}>
                  {option.label}
                </SelectItem>
              ))}
            </SelectPopup>
          </Select>
        </>
      }
    />
  );
}

const WORKTREE_SUBMODULES_OPTIONS: ReadonlyArray<{
  readonly value: WorktreeSubmodulesMode;
  readonly label: string;
}> = [
  { value: "none", label: WORKTREE_SUBMODULES_LABELS.none },
  { value: "top-level", label: WORKTREE_SUBMODULES_LABELS["top-level"] },
  { value: "recursive", label: WORKTREE_SUBMODULES_LABELS.recursive },
];

export function WorktreeSubmodulesRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const mode = effective.worktreeSubmodules;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "worktreeSubmodules");
  return (
    <SettingsRow
      place="sourceControl.worktreeSubmodules"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="worktree submodules"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["worktreeSubmodules"],
                  }),
                )
              }
            />
          ) : null
        ) : mode !== DEFAULT_UNIFIED_SETTINGS.worktreeSubmodules ? (
          <SettingResetButton
            label="worktree submodules"
            onClick={() =>
              updateSettings({
                worktreeSubmodules: DEFAULT_UNIFIED_SETTINGS.worktreeSubmodules,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          disabled={!isConfigReady}
          value={mode}
          onValueChange={(value) => {
            if (value === "none" || value === "top-level" || value === "recursive") {
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    worktreeSubmodules: value,
                  }),
                );
              } else {
                updateSettings({ worktreeSubmodules: value });
              }
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-48" aria-label="Worktree submodules">
            <SelectValue>{WORKTREE_SUBMODULES_LABELS[mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {WORKTREE_SUBMODULES_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function WorktreesDirectoryRow() {
  const {
    settings,
    environmentId,
    descriptor,
    isLocalDesktopComputer,
    isConfigReady,
    updateSettingsAndPersist,
  } = useScopedSourceControlServerSettings();
  const worktreesDirectory = settings.worktreesDirectory;
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isPickingFolder, setIsPickingFolder] = useState(false);

  const platform: WorktreesDirectoryPlatform =
    descriptor?.platform.os === "windows"
      ? "windows"
      : descriptor?.platform.os === "darwin" || descriptor?.platform.os === "linux"
        ? "posix"
        : "any";
  const canPickFolder =
    isLocalDesktopComputer && typeof window !== "undefined" && window.desktopBridge !== undefined;

  const commitPath = (next: string) => {
    if (!isConfigReady) return;
    const trimmed = next.trim();
    const invalidReason = validateWorktreesDirectory(trimmed, platform);
    if (invalidReason !== null) {
      setValidationError(invalidReason);
      return;
    }
    if (trimmed === worktreesDirectory && validationError === null) return;
    setValidationError(null);
    setIsSaving(true);
    // Persist before updating local store so a server-side path rejection never
    // leaves the rejected value stuck in client settings.
    void updateSettingsAndPersist({ worktreesDirectory: trimmed }, { optimistic: false })
      .then(() => {
        setValidationError(null);
      })
      .catch((error: unknown) => {
        setValidationError(
          error instanceof Error ? error.message : "Could not save worktrees directory.",
        );
      })
      .finally(() => {
        setIsSaving(false);
      });
  };

  const handleBrowse = async () => {
    if (!canPickFolder || isPickingFolder || !isConfigReady) {
      return;
    }
    const api = readLocalApi();
    if (!api) {
      return;
    }
    setIsPickingFolder(true);
    try {
      const trimmed = worktreesDirectory.trim();
      const picked = await api.dialogs.pickFolder(
        trimmed.length > 0 ? { initialPath: trimmed } : undefined,
      );
      if (picked) {
        commitPath(picked);
      }
    } catch {
      // Ignore picker cancellations or errors.
    } finally {
      setIsPickingFolder(false);
    }
  };

  return (
    <SettingsRow
      place="sourceControl.worktreesDirectory"
      status={
        validationError ? (
          <span className="text-destructive-foreground">{validationError}</span>
        ) : null
      }
      resetAction={
        isConfigReady && worktreesDirectory.length > 0 ? (
          <SettingResetButton label="worktrees directory" onClick={() => commitPath("")} />
        ) : null
      }
      control={
        <div className="flex w-full items-center gap-2 sm:w-72">
          <DraftInput
            key={environmentId ?? "primary"}
            size="sm"
            className="min-w-0 flex-1 font-mono text-xs"
            value={worktreesDirectory}
            placeholder={
              platform === "windows" ? "~\\.threadlines\\worktrees" : "~/.threadlines/worktrees"
            }
            spellCheck={false}
            aria-label="Worktrees directory"
            disabled={!isConfigReady || isSaving}
            onCommit={commitPath}
          />
          {canPickFolder ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!isConfigReady || isPickingFolder || isSaving}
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

function formatWorktreeCount(count: number): string {
  return count === 1 ? "1 worktree" : `${count} worktrees`;
}

function formatBranchCount(count: number): string {
  return count === 1 ? "1 merged branch" : `${count} merged branches`;
}

function groupWorktreeCleanupCandidatesByProject(
  candidates: ReadonlyArray<VcsWorktreeCleanupCandidate>,
): ReadonlyArray<{
  readonly projectId: string;
  readonly projectTitle: string;
  readonly candidates: ReadonlyArray<VcsWorktreeCleanupCandidate>;
}> {
  const groups = new Map<
    string,
    {
      readonly projectId: string;
      readonly projectTitle: string;
      readonly candidates: VcsWorktreeCleanupCandidate[];
    }
  >();
  for (const candidate of candidates) {
    const existing = groups.get(candidate.projectId);
    if (existing) {
      existing.candidates.push(candidate);
    } else {
      groups.set(candidate.projectId, {
        projectId: candidate.projectId,
        projectTitle: candidate.projectTitle,
        candidates: [candidate],
      });
    }
  }
  return [...groups.values()];
}

const storageModeLabels = {
  automatic: "Automatic",
  "save-space": "Save space",
  manual: "Manual",
} as const;

export function WorktreeStorageRow() {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const mode = settings.worktreeStorageMode;
  return (
    <SettingsRow
      place="sourceControl.worktreeStorage"
      status={
        mode === "manual"
          ? "Threadlines keeps worktrees linked to threads."
          : mode === "automatic"
            ? "Keeps 14 days of work and the 15 most recent worktrees, or 5 when disk space runs low."
            : "Keeps 7 days of work and the 5 most recent worktrees, or 2 when disk space runs low."
      }
      control={
        <Select
          value={mode}
          onValueChange={(value) => {
            if (value === "manual" || value === "automatic" || value === "save-space")
              updateSettings({ worktreeStorageMode: value });
          }}
          disabled={!isConfigReady}
        >
          <SelectTrigger className="w-full sm:w-36" aria-label="Thread worktrees">
            <SelectValue>{storageModeLabels[mode]}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {Object.entries(storageModeLabels).map(([value, label]) => (
              <SelectItem key={value} value={value}>
                {label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function RebuildDependenciesRow() {
  const { settings, descriptor, isConfigReady, updateSettings } =
    useScopedSourceControlServerSettings();
  // Threadlines from before the Storage page clears nothing in worktrees that stay.
  const isOlder = descriptor != null && descriptor.capabilities.storageReport !== true;
  return (
    <SettingsRow
      place="sourceControl.rebuildDependencies"
      description={
        isOlder
          ? "Also clean up worktrees that still hold packages, build files or tool caches. Worktrees with any other ignored file, such as .env, are kept."
          : undefined
      }
      control={
        <Switch
          checked={settings.worktreeRebuildDependencies}
          disabled={!isConfigReady}
          onCheckedChange={(checked) =>
            updateSettings({ worktreeRebuildDependencies: Boolean(checked) })
          }
          aria-label="Clear packages and build files"
        />
      }
    />
  );
}

export function BuildFilesLimitRow({
  nested = false,
}: {
  /** Drawn under Clear packages and build files. */
  readonly nested?: boolean;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  return (
    <SettingsRow
      place="sourceControl.buildFilesLimit"
      nested={nested}
      control={
        <BuildFilesLimitSelect
          limitGb={settings.worktreeBuildFilesLimitGb}
          onChange={(worktreeBuildFilesLimitGb) => updateSettings({ worktreeBuildFilesLimitGb })}
          disabled={!isConfigReady || !settings.worktreeRebuildDependencies}
          className="w-full sm:w-36"
        />
      }
    />
  );
}

export function AutoCleanupWorktreesRow() {
  const { settings, environmentId, isConfigReady, updateSettings } =
    useScopedSourceControlServerSettings();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const queryClient = useQueryClient();
  const resolvedEnvironmentId = environmentId ?? primaryEnvironmentId;
  const autoCleanupDays = settings.autoCleanupUnusedWorktreesDays;
  const deleteBranch = settings.autoCleanupUnusedWorktreesDeleteBranch;
  const previewDays = resolveWorktreeAutoCleanupPreviewDays(autoCleanupDays);

  const draftThreadsByThreadKey = useComposerDraftStore((state) => state.draftThreadsByThreadKey);
  const draftWorktreePaths = useMemo(() => {
    if (!resolvedEnvironmentId) return [] as string[];
    const paths: string[] = [];
    for (const draft of Object.values(draftThreadsByThreadKey)) {
      if (
        draft.environmentId === resolvedEnvironmentId &&
        !draft.promotedTo &&
        draft.worktreePath
      ) {
        paths.push(draft.worktreePath);
      }
    }
    return paths;
  }, [draftThreadsByThreadKey, resolvedEnvironmentId]);

  const scopeKey = `${resolvedEnvironmentId ?? "none"}:${autoCleanupDays}:${deleteBranch ? "1" : "0"}:${settings.worktreeRebuildDependencies ? "1" : "0"}`;
  const requestIdRef = useRef(0);
  const [cleanupState, setCleanupState] = useState<{
    readonly scopeKey: string;
    readonly requestId: number;
    readonly isPreviewing: boolean;
    readonly previewResult: VcsPreviewWorktreeCleanupResult | null;
    readonly previewError: string | null;
    readonly confirmOpen: boolean;
    readonly isRunning: boolean;
    readonly runResult: VcsRunWorktreeCleanupResult | null;
    readonly runError: string | null;
  } | null>(null);

  const activeState = cleanupState?.scopeKey === scopeKey ? cleanupState : null;
  const isPreviewing = activeState?.isPreviewing ?? false;
  const previewResult = activeState?.previewResult ?? null;
  const previewError = activeState?.previewError ?? null;
  const confirmOpen = activeState?.confirmOpen ?? false;
  const isRunning = activeState?.isRunning ?? false;
  const runResult = activeState?.runResult ?? null;
  const runError = activeState?.runError ?? null;

  const visibleCandidates = useMemo(() => {
    if (!previewResult) return [] as ReadonlyArray<VcsWorktreeCleanupCandidate>;
    if (draftWorktreePaths.length === 0) return previewResult.candidates;
    return previewResult.candidates.filter(
      (candidate) =>
        !draftWorktreePaths.some((draftPath) =>
          isWorkspacePathAtOrInside(draftPath, candidate.path),
        ),
    );
  }, [draftWorktreePaths, previewResult]);

  const groupedCandidates = useMemo(
    () => groupWorktreeCleanupCandidatesByProject(visibleCandidates),
    [visibleCandidates],
  );

  const handleDaysChange = (nextValue: string | null) => {
    if (nextValue === null || !isConfigReady) return;
    const parsed = Number(nextValue);
    if (
      !AUTO_CLEANUP_UNUSED_WORKTREES_DAY_OPTIONS.includes(parsed as AutoCleanupUnusedWorktreesDays)
    ) {
      return;
    }
    updateSettings({
      autoCleanupUnusedWorktreesDays: parsed as AutoCleanupUnusedWorktreesDays,
    });
  };

  const handlePreview = async () => {
    if (!isConfigReady || !resolvedEnvironmentId || isPreviewing || isRunning) {
      return;
    }
    const api = readEnvironmentApi(resolvedEnvironmentId);
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const requestScopeKey = scopeKey;
    if (!api) {
      setCleanupState({
        scopeKey: requestScopeKey,
        requestId,
        isPreviewing: false,
        previewResult: null,
        previewError: "Computer connection is not ready.",
        confirmOpen: false,
        isRunning: false,
        runResult: null,
        runError: null,
      });
      return;
    }
    setCleanupState({
      scopeKey: requestScopeKey,
      requestId,
      isPreviewing: true,
      previewResult: null,
      previewError: null,
      confirmOpen: false,
      isRunning: false,
      runResult: null,
      runError: null,
    });
    try {
      const result = await api.vcs.previewWorktreeCleanup({
        olderThanDays: previewDays,
        deleteBranch,
        ...(draftWorktreePaths.length > 0 ? { excludePaths: draftWorktreePaths } : {}),
      });
      setCleanupState((current) =>
        current?.requestId === requestId && current.scopeKey === requestScopeKey
          ? {
              ...current,
              isPreviewing: false,
              previewResult: result,
              previewError: null,
            }
          : current,
      );
    } catch (error) {
      setCleanupState((current) =>
        current?.requestId === requestId && current.scopeKey === requestScopeKey
          ? {
              ...current,
              isPreviewing: false,
              previewResult: null,
              previewError:
                error instanceof Error ? error.message : "Could not scan unused worktrees.",
            }
          : current,
      );
    }
  };

  const setConfirmOpen = (open: boolean) => {
    setCleanupState((current) =>
      current?.scopeKey === scopeKey ? { ...current, confirmOpen: open } : current,
    );
  };

  const handleConfirmCleanup = async () => {
    if (!isConfigReady || !resolvedEnvironmentId || isRunning || visibleCandidates.length === 0) {
      return;
    }
    const api = readEnvironmentApi(resolvedEnvironmentId);
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    const requestScopeKey = scopeKey;
    if (!api) {
      setCleanupState({
        scopeKey: requestScopeKey,
        requestId,
        isPreviewing: false,
        previewResult: null,
        previewError: null,
        confirmOpen: false,
        isRunning: false,
        runResult: null,
        runError: "Computer connection is not ready.",
      });
      return;
    }
    const targetPaths = visibleCandidates.map((candidate) => candidate.path);
    const targetDays = previewResult?.olderThanDays ?? previewDays;
    setCleanupState((current) => ({
      scopeKey: requestScopeKey,
      requestId,
      isPreviewing: false,
      previewResult: current?.scopeKey === requestScopeKey ? current.previewResult : null,
      previewError: null,
      confirmOpen: true,
      isRunning: true,
      runResult: null,
      runError: null,
    }));
    try {
      const result = await api.vcs.runWorktreeCleanup({
        olderThanDays: targetDays,
        deleteBranch,
        paths: targetPaths,
        ...(draftWorktreePaths.length > 0 ? { excludePaths: draftWorktreePaths } : {}),
      });
      setCleanupState((current) =>
        current?.requestId === requestId && current.scopeKey === requestScopeKey
          ? {
              ...current,
              confirmOpen: false,
              isRunning: false,
              previewResult: null,
              runResult: result,
              runError: null,
            }
          : current,
      );
      void queryClient.invalidateQueries({ queryKey: gitQueryKeys.all });
    } catch (error) {
      setCleanupState((current) =>
        current?.requestId === requestId && current.scopeKey === requestScopeKey
          ? {
              ...current,
              confirmOpen: false,
              isRunning: false,
              runError: describeWorktreeRemovalError(error),
            }
          : current,
      );
    }
  };

  const branchesToDeleteCount = visibleCandidates.filter(
    (candidate) => candidate.willDeleteBranch,
  ).length;
  const visibleGroups = groupedCandidates.slice(0, 5);
  const remainingGroupCount = groupedCandidates.length - visibleGroups.length;
  const showInlineDetails =
    previewError !== null || previewResult !== null || runError !== null || runResult !== null;

  return (
    <>
      <SettingsRow
        place="sourceControl.autoCleanupWorktrees"
        status={
          previewError ? (
            <span className="text-destructive-foreground">{previewError}</span>
          ) : runError ? (
            <span className="text-destructive-foreground">{runError}</span>
          ) : null
        }
        resetAction={
          isConfigReady && autoCleanupDays !== DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DAYS ? (
            <SettingResetButton
              label="clean up unused worktrees"
              onClick={() =>
                updateSettings({
                  autoCleanupUnusedWorktreesDays: DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DAYS,
                })
              }
            />
          ) : null
        }
        control={
          <div className="flex w-full items-center gap-2 sm:w-auto">
            <Select
              value={String(autoCleanupDays)}
              onValueChange={handleDaysChange}
              disabled={!isConfigReady}
            >
              <SelectTrigger className="w-full sm:w-36" aria-label="Clean up unused worktrees">
                <SelectValue>{formatWorktreeAutoCleanupDaysLabel(autoCleanupDays)}</SelectValue>
              </SelectTrigger>
              <SelectPopup align="end" alignItemWithTrigger={false}>
                {AUTO_CLEANUP_UNUSED_WORKTREES_DAY_OPTIONS.map((days) => (
                  <SelectItem key={days} value={String(days)}>
                    {formatWorktreeAutoCleanupDaysLabel(days)}
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
            <Button
              type="button"
              variant="outline"
              disabled={!isConfigReady || !resolvedEnvironmentId || isPreviewing || isRunning}
              onClick={() => {
                void handlePreview();
              }}
            >
              {isPreviewing ? "Scanning..." : "Preview"}
            </Button>
          </div>
        }
      >
        {showInlineDetails ? (
          <div className="mt-3 border-t border-group-divider py-2.5 text-xs">
            {previewResult !== null ? (
              <div className="grid gap-2">
                {autoCleanupDays === 0 ? (
                  <p className="text-muted-foreground">
                    Previewing unused worktrees with no commits, edits, or creation activity for{" "}
                    {formatWorktreeAutoCleanupSummaryPhrase(previewResult.olderThanDays)} (automatic
                    cleanup is off).
                  </p>
                ) : null}
                {visibleCandidates.length === 0 ? (
                  <p className="text-muted-foreground">
                    No safe unused worktrees have been inactive for{" "}
                    {formatWorktreeAutoCleanupSummaryPhrase(previewResult.olderThanDays)}.
                    {previewResult.keptUnusedCount > 0
                      ? ` ${formatWorktreeCount(previewResult.keptUnusedCount)} with uncommitted, ignored, unmerged, locked, or recent changes ${previewResult.keptUnusedCount === 1 ? "was" : "were"} left for manual cleanup.`
                      : ""}
                  </p>
                ) : (
                  <>
                    <div className="grid gap-1.5">
                      {visibleGroups.map((group) => (
                        <div
                          key={group.projectId}
                          className="flex min-w-0 items-baseline justify-between gap-3"
                        >
                          <div className="min-w-0">
                            <span className="truncate font-medium text-foreground">
                              {group.projectTitle}
                            </span>
                            <span className="ms-2 truncate font-mono text-[11px] text-muted-foreground">
                              {group.candidates
                                .slice(0, 3)
                                .map(
                                  (candidate) =>
                                    `${formatWorktreePathForDisplay(candidate.path)} (${candidate.refName})`,
                                )
                                .join(", ")}
                              {group.candidates.length > 3
                                ? ` +${group.candidates.length - 3} more`
                                : ""}
                            </span>
                          </div>
                          <span className="shrink-0 font-mono text-[11px] text-muted-foreground tabular-nums">
                            {formatWorktreeCount(group.candidates.length)}
                          </span>
                        </div>
                      ))}
                      {remainingGroupCount > 0 ? (
                        <div className="text-muted-foreground">
                          {remainingGroupCount} more{" "}
                          {remainingGroupCount === 1 ? "project has" : "projects have"} eligible
                          worktrees.
                        </div>
                      ) : null}
                    </div>
                    {previewResult.keptUnusedCount > 0 ? (
                      <p className="text-muted-foreground">
                        {formatWorktreeCount(previewResult.keptUnusedCount)} with uncommitted,
                        ignored, unmerged, locked, or recent changes{" "}
                        {previewResult.keptUnusedCount === 1 ? "is" : "are"} left for manual
                        cleanup.
                      </p>
                    ) : null}
                    <div className="flex items-center justify-end pt-1">
                      <Button
                        type="button"
                        variant="destructive-outline"
                        disabled={!isConfigReady || isRunning}
                        onClick={() => setConfirmOpen(true)}
                      >
                        Clean up {formatWorktreeCount(visibleCandidates.length)}...
                      </Button>
                    </div>
                  </>
                )}
              </div>
            ) : null}
            {runResult !== null ? (
              <div className="grid gap-1.5">
                <p className="text-muted-foreground">
                  Removed {formatWorktreeCount(runResult.removedCount)}
                  {runResult.deletedBranchCount > 0
                    ? ` and deleted ${formatBranchCount(runResult.deletedBranchCount)}`
                    : ""}
                  .
                </p>
                {runResult.skipped.length > 0 ? (
                  <div className="grid gap-1 text-muted-foreground">
                    {runResult.skipped.map((item) => (
                      <div key={`skip:${item.path}`} className="truncate">
                        Skipped {formatWorktreePathForDisplay(item.path)}: {item.reason}
                      </div>
                    ))}
                  </div>
                ) : null}
                {runResult.failed.length > 0 ? (
                  <div className="grid gap-1 text-destructive-foreground">
                    {runResult.failed.map((item) => (
                      <div key={`fail:${item.path}`} className="truncate">
                        {formatWorktreePathForDisplay(item.path)}:{" "}
                        {describeWorktreeRemovalError(new Error(item.reason))}
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </SettingsRow>
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open && !isRunning) setConfirmOpen(false);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Clean up {formatWorktreeCount(visibleCandidates.length)}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              This removes {formatWorktreeCount(visibleCandidates.length)} across{" "}
              {groupedCandidates
                .slice(0, 4)
                .map((group) => group.projectTitle)
                .join(", ")}
              {groupedCandidates.length > 4 ? ` and ${groupedCandidates.length - 4} more` : ""}.{" "}
              {branchesToDeleteCount > 0
                ? `${formatBranchCount(branchesToDeleteCount)} will also be deleted.`
                : "Local branches will be kept."}{" "}
              Each worktree is verified again right before removal and skipped if anything changed.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={isRunning} />}>
              Cancel
            </AlertDialogClose>
            <Button
              type="button"
              variant="destructive"
              disabled={isRunning}
              onClick={() => {
                void handleConfirmCleanup();
              }}
            >
              {isRunning ? "Cleaning up..." : "Clean up"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

export function AutoCleanupWorktreesDeleteBranchRow({
  nested = false,
}: {
  /** Drawn under Clean up unused worktrees. */
  readonly nested?: boolean;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const deleteBranch = settings.autoCleanupUnusedWorktreesDeleteBranch;
  return (
    <SettingsRow
      place="sourceControl.autoCleanupWorktreesDeleteBranch"
      nested={nested}
      resetAction={
        isConfigReady && deleteBranch !== DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DELETE_BRANCH ? (
          <SettingResetButton
            label="delete merged branches during cleanup"
            onClick={() =>
              updateSettings({
                autoCleanupUnusedWorktreesDeleteBranch:
                  DEFAULT_AUTO_CLEANUP_UNUSED_WORKTREES_DELETE_BRANCH,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={deleteBranch}
          disabled={!isConfigReady}
          onCheckedChange={(checked) =>
            updateSettings({ autoCleanupUnusedWorktreesDeleteBranch: Boolean(checked) })
          }
          aria-label="Delete merged branches during cleanup"
        />
      }
    />
  );
}

/** Commits & pull requests › Commits and writing. */
function CommitsAndBranchesSection({
  description,
  projectId = null,
}: {
  readonly description?: ReactNode;
  readonly projectId?: ProjectId | null;
}) {
  return (
    <SettingsSection place="sourceControl.commitsAndBranches" description={description}>
      <DefaultCommitActionRow projectId={projectId} />
      <DefaultBranchPushPolicyRow projectId={projectId} />
      <BranchPrefixRow projectId={projectId} />
      <WritingStyleRow projectId={projectId} />
      <WriterModelRow projectId={projectId} />
    </SettingsSection>
  );
}

/**
 * Worktrees › New worktrees. The folder is the computer's alone, so a project
 * shows where its worktrees branch from in its place.
 */
function NewWorktreesSection({
  description,
  projectId = null,
}: {
  readonly description?: ReactNode;
  readonly projectId?: ProjectId | null;
}) {
  const { isPrimaryBackend, descriptor } = useScopedSourceControlServerSettings();
  return (
    <SettingsSection place="worktrees.newWorktrees" description={description}>
      {projectId === null ? (
        isPrimaryBackend ? (
          <ShownPlace place="sourceControl.worktreesDirectory">
            <WorktreesDirectoryRow />
          </ShownPlace>
        ) : descriptor?.capabilities.customWorktreesDirectory === true ? (
          <WorktreesDirectoryRow />
        ) : null
      ) : null}
      <AutoNameWorktreeBranchesRow projectId={projectId} />
      {projectId !== null ? <ProjectNewWorktreeBaseRow projectId={projectId} /> : null}
      <WorktreeSubmodulesRow projectId={projectId} />
    </SettingsSection>
  );
}

/** Worktrees › Cleanup: the computer's own, never a project's. */
function WorktreeCleanupSection({ description }: { readonly description?: ReactNode }) {
  const { isPrimaryBackend, descriptor } = useScopedSourceControlServerSettings();
  const content = (
    <SettingsSection place="worktrees.cleanup" description={description}>
      {descriptor?.capabilities.worktreeStorage ? <WorktreeStorageRow /> : null}
      <AutoCleanupWorktreesRow />
      <AutoCleanupWorktreesDeleteBranchRow nested />
      {descriptor?.capabilities.worktreeStorage ? <RebuildDependenciesRow /> : null}
      {descriptor?.capabilities.worktreeBuildFilesLimit ? <BuildFilesLimitRow nested /> : null}
    </SettingsSection>
  );
  if (isPrimaryBackend) return <ShownPlace place="worktrees.cleanup">{content}</ShownPlace>;
  return descriptor?.capabilities.automaticWorktreeCleanup === true ? content : null;
}

function unusableReviewModelNote(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection,
): string | null {
  if (canRunOnComputer(providers, selection.instanceId)) return null;
  const entry = deriveDisplayProviderInstanceEntries(providers).find(
    (candidate) => candidate.instanceId === selection.instanceId,
  );
  const name = entry?.displayName ?? "This provider";
  return entry
    ? `${name} is turned off. Code reviews will ask which reviewer to use until it's back.`
    : `${name} isn't set up here. Code reviews will ask which reviewer to use.`;
}

export function ReviewModelRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, unifiedSettings, providers, isConfigReady, updateSettings } =
    useScopedSourceControlServerSettings();
  const instanceEntries = deriveDisplayProviderInstanceEntries(providers);
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const selection = effective.reviewModelSelection;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "reviewModelSelection");
  const firstInstanceId = (instanceEntries.find((entry) => entry.enabled) ?? instanceEntries[0])
    ?.instanceId;
  const unusable = selection === null ? null : unusableReviewModelNote(providers, selection);
  return (
    <SettingsRow
      place="sourceControl.reviewModel"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      description={
        selection === null
          ? "Opens the reviewer picker each time you start a code review from the Source tab."
          : "Starts code reviews directly with this provider and model when it's ready."
      }
      status={unusable}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="default code review agent"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["reviewModelSelection"],
                  }),
                )
              }
            />
          ) : null
        ) : selection !== null ? (
          <SettingResetButton
            label="default code review agent"
            onClick={() => updateSettings({ sourceControlReviewModelSelection: null })}
          />
        ) : null
      }
      control={
        selection !== null || firstInstanceId !== undefined ? (
          <ModelSelectionControl
            disabled={!isConfigReady}
            selection={
              selection ??
              createModelSelection(firstInstanceId ?? ProviderInstanceId.make("codex"), "")
            }
            settings={unifiedSettings}
            serverProviders={providers}
            instanceEntries={instanceEntries}
            onSelectionChange={(next) => {
              if (!isConfigReady) return;
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    reviewModelSelection: next,
                  }),
                );
              } else {
                updateSettings({ sourceControlReviewModelSelection: next });
              }
            }}
            leadingChoice={{
              label: "Ask each time",
              description: "Choose a reviewer when starting each code review",
              selected: selection === null,
              onSelect: () => {
                if (!isConfigReady) return;
                if (projectId !== null) {
                  updateSettings(
                    buildSourceControlProjectOverridePatch(projectId, {
                      reviewModelSelection: null,
                    }),
                  );
                } else {
                  updateSettings({ sourceControlReviewModelSelection: null });
                }
              },
            }}
          />
        ) : null
      }
    />
  );
}

const PR_AUTO_FIX_DEFAULT_OPTIONS: ReadonlyArray<{
  readonly value: PullRequestAutoFixDefaultMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "off",
    label: PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS.off,
    description:
      "Leave PR auto-fix off until you enable it on a pull request. When turned on manually, it watches both failing checks and review comments.",
  },
  {
    value: "checks",
    label: PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS.checks,
    description:
      "Automatically turns on PR auto-fix for GitHub, GitLab, Bitbucket Cloud, Azure DevOps, and Gitea/Forgejo pull requests and merge requests created in Threadlines, responding to failing checks and merge queue failures only.",
  },
  {
    value: "checks_and_comments",
    label: PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS.checks_and_comments,
    description:
      "Automatically turns on PR auto-fix for GitHub, GitLab, Bitbucket Cloud, Azure DevOps, and Gitea/Forgejo pull requests and merge requests created in Threadlines, responding to failing checks and new review comments.",
  },
];

export function PullRequestAutoFixDefaultRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const mode = effective.pullRequestAutoFixDefault;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "pullRequestAutoFixDefault");
  const selected =
    PR_AUTO_FIX_DEFAULT_OPTIONS.find((option) => option.value === mode) ??
    PR_AUTO_FIX_DEFAULT_OPTIONS[0]!;
  return (
    <SettingsRow
      place="sourceControl.pullRequestAutoFixDefault"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      description={selected.description}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="PR auto-fix default"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["pullRequestAutoFixDefault"],
                  }),
                )
              }
            />
          ) : null
        ) : mode !== DEFAULT_UNIFIED_SETTINGS.pullRequestAutoFixDefault ? (
          <SettingResetButton
            label="PR auto-fix default"
            onClick={() =>
              updateSettings({
                pullRequestAutoFixDefault: DEFAULT_UNIFIED_SETTINGS.pullRequestAutoFixDefault,
              })
            }
          />
        ) : null
      }
      control={
        <Select
          disabled={!isConfigReady}
          value={mode}
          onValueChange={(value) => {
            if (value === "off" || value === "checks" || value === "checks_and_comments") {
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    pullRequestAutoFixDefault: value,
                  }),
                );
              } else {
                updateSettings({ pullRequestAutoFixDefault: value });
              }
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-48" aria-label="PR auto-fix default">
            <SelectValue>{selected.label}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {PR_AUTO_FIX_DEFAULT_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    />
  );
}

export function PullRequestAutoFixMaxRoundsRow({
  projectId = null,
  nested = false,
}: {
  readonly projectId?: ProjectId | null;
  /** Drawn under PR auto-fix default. It stays on: it also limits auto-fix turned on for one PR. */
  readonly nested?: boolean;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const maxRounds = effective.pullRequestAutoFixMaxRounds;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "pullRequestAutoFixMaxRounds");
  return (
    <SettingsRow
      place="sourceControl.pullRequestAutoFixMaxRounds"
      nested={nested}
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="max auto-fix rounds"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["pullRequestAutoFixMaxRounds"],
                  }),
                )
              }
            />
          ) : null
        ) : maxRounds !== DEFAULT_UNIFIED_SETTINGS.pullRequestAutoFixMaxRounds ? (
          <SettingResetButton
            label="max auto-fix rounds"
            onClick={() =>
              updateSettings({
                pullRequestAutoFixMaxRounds: DEFAULT_UNIFIED_SETTINGS.pullRequestAutoFixMaxRounds,
              })
            }
          />
        ) : null
      }
      control={
        <div className="flex items-center gap-1.5">
          <NumberField
            disabled={!isConfigReady}
            value={maxRounds}
            min={PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MIN}
            max={PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MAX}
            step={1}
            size="sm"
            className="w-28"
            onValueChange={(value) => {
              const clamped = clampAutoFixMaxRounds(value);
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    pullRequestAutoFixMaxRounds: clamped,
                  }),
                );
              } else {
                updateSettings({ pullRequestAutoFixMaxRounds: clamped });
              }
            }}
          >
            <NumberFieldGroup>
              <NumberFieldDecrement aria-label="Decrease max auto-fix rounds" />
              <NumberFieldInput aria-label="Max PR auto-fix rounds" />
              <NumberFieldIncrement aria-label="Increase max auto-fix rounds" />
            </NumberFieldGroup>
          </NumberField>
          <span className="text-xs text-muted-foreground">rounds</span>
        </div>
      }
    />
  );
}

export function RemoveAgentCreditsOnMergeRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const enabled = effective.removeAgentCreditsOnMerge;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "removeAgentCreditsOnMerge");
  return (
    <SettingsRow
      place="sourceControl.removeAgentCreditsOnMerge"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="strip AI co-author trailers on merge"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["removeAgentCreditsOnMerge"],
                  }),
                )
              }
            />
          ) : null
        ) : enabled !== DEFAULT_UNIFIED_SETTINGS.removeAgentCreditsOnMerge ? (
          <SettingResetButton
            label="strip AI co-author trailers on merge"
            onClick={() =>
              updateSettings({
                removeAgentCreditsOnMerge: DEFAULT_UNIFIED_SETTINGS.removeAgentCreditsOnMerge,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          disabled={!isConfigReady}
          checked={enabled}
          onCheckedChange={(checked) => {
            const next = Boolean(checked);
            if (projectId !== null) {
              updateSettings(
                buildSourceControlProjectOverridePatch(projectId, {
                  removeAgentCreditsOnMerge: next,
                }),
              );
            } else {
              updateSettings({ removeAgentCreditsOnMerge: next });
            }
          }}
          aria-label="Strip AI co-author trailers on merge"
        />
      }
    />
  );
}

function ReviewsAndPullRequestsSection({
  description,
  projectId = null,
}: {
  readonly description?: ReactNode;
  readonly projectId?: ProjectId | null;
}) {
  return (
    <SettingsSection place="sourceControl.reviewsAndPullRequests" description={description}>
      <ReviewModelRow projectId={projectId} />
      <PullRequestAutoFixDefaultRow projectId={projectId} />
      <PullRequestAutoFixMaxRoundsRow projectId={projectId} nested />
      <FollowPrTemplatesRow projectId={projectId} />
      <RemoveAgentCreditsOnMergeRow projectId={projectId} />
    </SettingsSection>
  );
}

const AGENT_GIT_RULES_SECTION_NOTE =
  "Limit Git and pull request actions by run type. Enforced directly in Claude Code and Pi, and through instructions and approval checks in other agents.";

type AgentGitBlockedScopeSettingKey =
  | "agentGitBlockCommitsIn"
  | "agentGitBlockPushIn"
  | "agentGitBlockPullRequestsIn"
  | "agentGitBlockForcePushIn";

/** One run-type rule: its stored blocked list, and how to change or reset it. */
function useAgentGitScopeRule(
  settingKey: AgentGitBlockedScopeSettingKey,
  projectId: ProjectId | null,
) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const blocked = effective[settingKey];
  const defaultBlocked = DEFAULT_UNIFIED_SETTINGS[settingKey];
  const isOverridden = isProjectFieldOverridden(settings, projectId, settingKey);
  const isDirty = !areAgentGitBlockedScopesEqual(blocked, defaultBlocked);

  // An empty list in a project is a real override: it allows everything there
  // even when the computer blocks it.
  const commitBlocked = (next: ReadonlyArray<AgentGitScope>) => {
    const normalized = normalizeAgentGitBlockedScopes(next);
    if (projectId !== null) {
      updateSettings(
        buildSourceControlProjectOverridePatch(projectId, {
          [settingKey]: normalized,
        }),
      );
    } else {
      updateSettings({ [settingKey]: normalized });
    }
  };
  const setAllowed = (scope: AgentGitScope, allowed: boolean) =>
    commitBlocked(allowed ? blocked.filter((entry) => entry !== scope) : [...blocked, scope]);
  const reset =
    projectId !== null
      ? isOverridden
        ? () =>
            updateSettings(
              buildSourceControlProjectOverridePatch(projectId, {
                clear: [settingKey],
              }),
            )
        : null
      : isDirty
        ? () => updateSettings({ [settingKey]: defaultBlocked })
        : null;

  return { blocked, isConfigReady, isOverridden, commitBlocked, setAllowed, reset, projectId };
}

function AgentGitScopeRuleResetAction({
  rule,
  resetLabel,
}: {
  readonly rule: ReturnType<typeof useAgentGitScopeRule>;
  readonly resetLabel: string;
}) {
  if (!rule.isConfigReady || rule.reset === null) return null;
  return rule.projectId !== null ? (
    <ProjectSettingResetButton label={resetLabel} onClick={rule.reset} />
  ) : (
    <SettingResetButton label={resetLabel} onClick={rule.reset} />
  );
}

function AgentGitScopeRuleRow({
  place,
  settingKey,
  ariaLabel,
  resetLabel,
  projectId = null,
}: {
  readonly place: SettingsPlaceId;
  readonly settingKey: AgentGitBlockedScopeSettingKey;
  readonly ariaLabel: string;
  readonly resetLabel: string;
  readonly projectId?: ProjectId | null;
}) {
  const rule = useAgentGitScopeRule(settingKey, projectId);
  const { blocked, isConfigReady, isOverridden, commitBlocked } = rule;

  const triggerLabel = formatAgentGitBlockedScopesTriggerLabel(blocked);
  const statusText =
    blocked.length > 0
      ? formatAgentGitBlockedScopesDescription(blocked)
      : isOverridden
        ? "Allowed everywhere for this project."
        : null;

  return (
    <SettingsRow
      place={place}
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      status={statusText}
      resetAction={<AgentGitScopeRuleResetAction rule={rule} resetLabel={resetLabel} />}
      control={
        <Menu>
          <MenuTrigger
            disabled={!isConfigReady}
            render={
              <SelectButton
                disabled={!isConfigReady}
                className="w-full sm:w-56"
                aria-label={`${ariaLabel}: ${triggerLabel}`}
              />
            }
          >
            {triggerLabel}
          </MenuTrigger>
          <MenuPopup align="end" className="w-64">
            <MenuGroup>
              <MenuGroupLabel>Allowed in</MenuGroupLabel>
              {AGENT_GIT_SCOPES.map((scope) => (
                <MenuCheckboxItem
                  key={scope}
                  checked={!blocked.includes(scope)}
                  onCheckedChange={(checked) => rule.setAllowed(scope, checked)}
                >
                  <span className="flex flex-col py-0.5">
                    <span className="leading-snug">{AGENT_GIT_SCOPE_LABELS[scope]}</span>
                    <span className="text-[11px] leading-snug text-muted-foreground">
                      {AGENT_GIT_SCOPE_DESCRIPTIONS[scope]}
                    </span>
                  </span>
                </MenuCheckboxItem>
              ))}
            </MenuGroup>
            <MenuSeparator />
            <MenuItem disabled={blocked.length === 0} onClick={() => commitBlocked([])}>
              Allow everywhere
            </MenuItem>
            <MenuItem
              disabled={blocked.length === AGENT_GIT_SCOPES.length}
              onClick={() => commitBlocked(AGENT_GIT_SCOPES)}
            >
              Block everywhere
            </MenuItem>
          </MenuPopup>
        </Menu>
      }
    />
  );
}

export function AgentGitCommitsRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  return (
    <AgentGitScopeRuleRow
      place="sourceControl.agentGitCommits"
      settingKey="agentGitBlockCommitsIn"
      ariaLabel="Agent commits rule"
      resetLabel="agent commits rule"
      projectId={projectId}
    />
  );
}

export function AgentGitPushRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  return (
    <AgentGitScopeRuleRow
      place="sourceControl.agentGitPush"
      settingKey="agentGitBlockPushIn"
      ariaLabel="Agent pushes rule"
      resetLabel="agent pushes rule"
      projectId={projectId}
    />
  );
}

export function AgentGitPullRequestsRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  return (
    <AgentGitScopeRuleRow
      place="sourceControl.agentGitPullRequests"
      settingKey="agentGitBlockPullRequestsIn"
      ariaLabel="Agent pull requests rule"
      resetLabel="agent pull requests rule"
      projectId={projectId}
    />
  );
}

export function AgentGitForcePushRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  return (
    <AgentGitScopeRuleRow
      place="sourceControl.agentGitForcePush"
      settingKey="agentGitBlockForcePushIn"
      ariaLabel="Agent force-pushes rule"
      resetLabel="agent force-pushes rule"
      projectId={projectId}
    />
  );
}

/**
 * The four run-type rules. The grid shows them side by side at `sm` and up;
 * below that, and in settings search, each is a row with a menu.
 */
const AGENT_GIT_SCOPE_RULES: ReadonlyArray<{
  readonly place: SettingsPlaceId;
  readonly settingKey: AgentGitBlockedScopeSettingKey;
  readonly resetLabel: string;
  readonly shortDescription: string;
}> = [
  {
    place: "sourceControl.agentGitCommits",
    settingKey: "agentGitBlockCommitsIn",
    resetLabel: "agent commits rule",
    shortDescription: "git commit and jj commit commands.",
  },
  {
    place: "sourceControl.agentGitPush",
    settingKey: "agentGitBlockPushIn",
    resetLabel: "agent pushes rule",
    shortDescription: "git push, jj git push, or jj gerrit upload.",
  },
  {
    place: "sourceControl.agentGitPullRequests",
    settingKey: "agentGitBlockPullRequestsIn",
    resetLabel: "agent pull requests rule",
    shortDescription:
      "Creating or merging pull requests and merge requests with gh, glab, az or tea.",
  },
  {
    place: "sourceControl.agentGitForcePush",
    settingKey: "agentGitBlockForcePushIn",
    resetLabel: "agent force-pushes rule",
    shortDescription: "Force-pushing or rewriting remote refs.",
  },
];

const AGENT_GIT_GRID_COLUMNS_CLASS = "grid grid-cols-[minmax(0,1fr)_repeat(4,96px)]";

function AgentGitScopeRuleGridRow({
  place,
  settingKey,
  resetLabel,
  shortDescription,
  projectId,
}: (typeof AGENT_GIT_SCOPE_RULES)[number] & { readonly projectId: ProjectId | null }) {
  const rule = useAgentGitScopeRule(settingKey, projectId);
  const title = placeById(place).title;
  return (
    <div
      data-place={place}
      className={cn(
        SETTINGS_GROUP_ROW_CLASS,
        AGENT_GIT_GRID_COLUMNS_CLASS,
        "items-center px-3.5 py-2",
      )}
    >
      <div className="min-w-0 space-y-0.5 pe-3">
        <div className="flex min-h-5 items-center gap-1.5">
          <h3 className="text-[13.5px] leading-[19px] font-medium text-foreground">{title}</h3>
          {rule.isOverridden ? <ProjectOverrideBadge /> : null}
          <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center">
            <AgentGitScopeRuleResetAction rule={rule} resetLabel={resetLabel} />
          </span>
        </div>
        <p className="text-[12.5px] leading-[18px] text-muted-foreground">{shortDescription}</p>
      </div>
      {AGENT_GIT_SCOPES.map((scope) => (
        <label
          key={scope}
          className="flex min-h-8 cursor-pointer items-center justify-center self-stretch has-data-disabled:cursor-default"
        >
          <Checkbox
            checked={!rule.blocked.includes(scope)}
            disabled={!rule.isConfigReady}
            onCheckedChange={(checked) => rule.setAllowed(scope, checked)}
            aria-label={`${title} in ${AGENT_GIT_SCOPE_LABELS[scope]}`}
          />
        </label>
      ))}
    </div>
  );
}

/** Each rule as a row of checkboxes, one column per run type. Checked means allowed. */
function AgentGitScopeRulesGrid({ projectId }: { readonly projectId: ProjectId | null }) {
  return (
    <div className="hidden sm:block" data-testid="agent-git-rules-grid">
      <div
        className={cn(
          AGENT_GIT_GRID_COLUMNS_CLASS,
          "items-end px-3.5 pt-2 pb-1.5 text-[11.5px] leading-4 text-muted-foreground select-none",
        )}
      >
        <span>Allowed in</span>
        {AGENT_GIT_SCOPES.map((scope) => (
          <span key={scope} className="px-1 text-center text-balance">
            {AGENT_GIT_SCOPE_LABELS[scope]}
          </span>
        ))}
      </div>
      {AGENT_GIT_SCOPE_RULES.map((rule) => (
        <AgentGitScopeRuleGridRow key={rule.place} {...rule} projectId={projectId} />
      ))}
    </div>
  );
}

export function AgentGitTrailersRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const enabled = effective.agentGitBlockAiTrailers;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "agentGitBlockAiTrailers");
  return (
    <SettingsRow
      place="sourceControl.agentGitTrailers"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="block AI co-author trailers"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["agentGitBlockAiTrailers"],
                  }),
                )
              }
            />
          ) : null
        ) : enabled !== DEFAULT_UNIFIED_SETTINGS.agentGitBlockAiTrailers ? (
          <SettingResetButton
            label="block AI co-author trailers"
            onClick={() =>
              updateSettings({
                agentGitBlockAiTrailers: DEFAULT_UNIFIED_SETTINGS.agentGitBlockAiTrailers,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          disabled={!isConfigReady}
          checked={enabled}
          onCheckedChange={(checked) => {
            const next = Boolean(checked);
            if (projectId !== null) {
              updateSettings(
                buildSourceControlProjectOverridePatch(projectId, {
                  agentGitBlockAiTrailers: next,
                }),
              );
            } else {
              updateSettings({ agentGitBlockAiTrailers: next });
            }
          }}
          aria-label="Block AI co-author trailers"
        />
      }
    />
  );
}

function AgentGitRulesSection({
  description,
  projectId = null,
}: {
  readonly description?: ReactNode;
  readonly projectId?: ProjectId | null;
}) {
  const { isPrimaryBackend, descriptor } = useScopedSourceControlServerSettings();
  const sectionDescription = description ? (
    <>
      {AGENT_GIT_RULES_SECTION_NOTE} {description}
    </>
  ) : (
    AGENT_GIT_RULES_SECTION_NOTE
  );
  const content = (
    <SettingsSection place="sourceControl.agentGitRules" description={sectionDescription}>
      <AgentGitScopeRulesGrid projectId={projectId} />
      {/* Below `sm` the grid is hidden and these menu rows take its place. */}
      <div className="sm:hidden">
        <AgentGitCommitsRow projectId={projectId} />
        <AgentGitPushRow projectId={projectId} />
        <AgentGitPullRequestsRow projectId={projectId} />
        <AgentGitForcePushRow projectId={projectId} />
      </div>
      <AgentGitTrailersRow projectId={projectId} />
    </SettingsSection>
  );
  if (isPrimaryBackend) {
    return <ShownPlace place="sourceControl.agentGitRules">{content}</ShownPlace>;
  }
  return descriptor?.capabilities.sourceControlAgentGitRules === true ? content : null;
}

function SourceControlPanelSection() {
  return (
    <SettingsSection place="sourceControl.panel">
      <OpenPanelByDefaultRow />
    </SettingsSection>
  );
}

export function OpenPanelByDefaultRow() {
  const sourceControlPanelDefaultOpen = useSettings(
    (settings) => settings.sourceControlPanelDefaultOpen,
  );
  const { updateSettings } = useUpdateSettings();

  return (
    <SettingsRow
      place="sourceControl.openPanelByDefault"
      resetAction={
        sourceControlPanelDefaultOpen !== DEFAULT_UNIFIED_SETTINGS.sourceControlPanelDefaultOpen ? (
          <SettingResetButton
            label="open panel by default"
            onClick={() =>
              updateSettings({
                sourceControlPanelDefaultOpen:
                  DEFAULT_UNIFIED_SETTINGS.sourceControlPanelDefaultOpen,
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={sourceControlPanelDefaultOpen}
          onCheckedChange={(checked) =>
            updateSettings({ sourceControlPanelDefaultOpen: Boolean(checked) })
          }
          aria-label="Open source control panel by default"
        />
      }
    />
  );
}

// Labels from the catalog (appPlaces), so an agent's settings change card
// words each style the way this row does.
const WRITING_STYLE_OPTIONS: ReadonlyArray<{
  readonly value: SourceControlWritingStyleMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    value: "repo_conventions",
    label: SOURCE_CONTROL_WRITING_STYLE_LABELS.repo_conventions,
    description:
      "In each project, matches the style of recent commit messages and merged pull requests.",
  },
  {
    value: "conventional_commits",
    label: SOURCE_CONTROL_WRITING_STYLE_LABELS.conventional_commits,
    description:
      "Uses Conventional Commit prefixes for commit messages; PR titles and descriptions stay concise.",
  },
  {
    value: "custom",
    label: SOURCE_CONTROL_WRITING_STYLE_LABELS.custom,
    description:
      "Applies your instructions to commit messages, PR titles, and PR descriptions in every project.",
  },
];

function isWritingStyleMode(value: string): value is SourceControlWritingStyleMode {
  return WRITING_STYLE_OPTIONS.some((option) => option.value === value);
}

export function WritingStyleRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, environmentId, isConfigReady, updateSettings } =
    useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const writingStyle = effective.writingStyle;
  const defaultWritingStyle = DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "writingStyle");
  const selectedStyleOption =
    WRITING_STYLE_OPTIONS.find((option) => option.value === writingStyle.mode) ??
    WRITING_STYLE_OPTIONS[0];
  const isStyleDirty =
    writingStyle.mode !== defaultWritingStyle.mode ||
    writingStyle.customInstructions !== defaultWritingStyle.customInstructions;
  return (
    <SettingsRow
      place="sourceControl.writingStyle"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      description={selectedStyleOption?.description ?? ""}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="source control writing style"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, { clear: ["writingStyle"] }),
                )
              }
            />
          ) : null
        ) : isStyleDirty ? (
          <SettingResetButton
            label="source control writing style"
            onClick={() =>
              updateSettings({
                sourceControlWritingStyle: {
                  mode: defaultWritingStyle.mode,
                  customInstructions: defaultWritingStyle.customInstructions,
                },
              })
            }
          />
        ) : null
      }
      control={
        <Select
          disabled={!isConfigReady}
          value={writingStyle.mode}
          onValueChange={(value) => {
            if (typeof value === "string" && isWritingStyleMode(value)) {
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    writingStyle: {
                      mode: value,
                      customInstructions: writingStyle.customInstructions,
                    },
                  }),
                );
              } else {
                updateSettings({
                  sourceControlWritingStyle: {
                    mode: value,
                  },
                });
              }
            }
          }}
        >
          <SelectTrigger className="w-full sm:w-56" aria-label="Source control writing style">
            <SelectValue>{selectedStyleOption?.label ?? ""}</SelectValue>
          </SelectTrigger>
          <SelectPopup align="end" alignItemWithTrigger={false}>
            {WRITING_STYLE_OPTIONS.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {option.label}
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      }
    >
      {writingStyle.mode === "custom" ? (
        <div className="pb-3.5 pt-3">
          <DraftTextarea
            key={`${environmentId ?? "primary"}:${projectId ?? "computer"}`}
            rows={4}
            value={writingStyle.customInstructions}
            placeholder="Keep titles concise. Use short bullet points in descriptions."
            aria-label="Custom source control writing instructions"
            disabled={!isConfigReady}
            onCommit={(next) => {
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    writingStyle: {
                      mode: writingStyle.mode,
                      customInstructions: next,
                    },
                  }),
                );
              } else {
                updateSettings({
                  sourceControlWritingStyle: {
                    customInstructions: next,
                  },
                });
              }
            }}
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}

export function FollowPrTemplatesRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, isConfigReady, updateSettings } = useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const followPrTemplates = effective.writingStyle.followPrTemplates;
  const defaultFollowPrTemplates =
    DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle.followPrTemplates;
  const isOverridden = isProjectFieldOverridden(settings, projectId, "followPrTemplates");
  return (
    <SettingsRow
      place="sourceControl.followPrTemplates"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        !isConfigReady ? null : projectId !== null ? (
          isOverridden ? (
            <ProjectSettingResetButton
              label="follow PR templates"
              onClick={() =>
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    clear: ["followPrTemplates"],
                  }),
                )
              }
            />
          ) : null
        ) : followPrTemplates !== defaultFollowPrTemplates ? (
          <SettingResetButton
            label="follow PR templates"
            onClick={() =>
              updateSettings({
                sourceControlWritingStyle: {
                  followPrTemplates: defaultFollowPrTemplates,
                },
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          disabled={!isConfigReady}
          checked={followPrTemplates}
          onCheckedChange={(checked) => {
            const next = Boolean(checked);
            if (projectId !== null) {
              updateSettings(
                buildSourceControlProjectOverridePatch(projectId, {
                  followPrTemplates: next,
                }),
              );
            } else {
              updateSettings({
                sourceControlWritingStyle: {
                  followPrTemplates: next,
                },
              });
            }
          }}
          aria-label="Follow repository pull request templates"
        />
      }
    />
  );
}

export function WriterModelRow({
  projectId = null,
}: {
  readonly projectId?: ProjectId | null;
} = {}) {
  const { settings, unifiedSettings, providers, isConfigReady, updateSettings } =
    useScopedSourceControlServerSettings();
  const effective = resolveEffectiveSourceControlSettings(settings, projectId);
  const isOverridden = isProjectFieldOverridden(settings, projectId, "writerModelSelection");
  const primarySelection = resolveAppModelSelectionState(unifiedSettings, providers);
  const writerSelection = resolveSourceControlWriterModelSelectionState(
    projectId !== null
      ? { ...unifiedSettings, sourceControlWriterModelSelection: effective.writerModelSelection }
      : unifiedSettings,
    providers,
  );
  const instanceEntries = textGenerationInstanceEntries(providers);
  return (
    <SettingsRow
      place="sourceControl.writerModel"
      badge={isOverridden ? <ProjectOverrideBadge /> : null}
      resetAction={
        isConfigReady && projectId !== null && isOverridden ? (
          <ProjectSettingResetButton
            label="dedicated source control writer model"
            onClick={() =>
              updateSettings(
                buildSourceControlProjectOverridePatch(projectId, {
                  clear: ["writerModelSelection"],
                }),
              )
            }
          />
        ) : null
      }
      control={
        <>
          {writerSelection ? (
            <TextGenerationModelControl
              disabled={!isConfigReady}
              selection={writerSelection}
              settings={unifiedSettings}
              serverProviders={providers}
              instanceEntries={instanceEntries}
              onSelectionChange={(nextSelection) => {
                if (!isConfigReady) return;
                const resolved = resolveAppModelSelectionState(
                  { ...unifiedSettings, textGenerationModelSelection: nextSelection },
                  providers,
                );
                if (projectId !== null) {
                  updateSettings(
                    buildSourceControlProjectOverridePatch(projectId, {
                      writerModelSelection: resolved,
                    }),
                  );
                } else {
                  updateSettings({ sourceControlWriterModelSelection: resolved });
                }
              }}
            />
          ) : null}
          <Switch
            disabled={!isConfigReady}
            checked={writerSelection !== null}
            onCheckedChange={(checked) => {
              const next = checked ? primarySelection : null;
              if (projectId !== null) {
                updateSettings(
                  buildSourceControlProjectOverridePatch(projectId, {
                    writerModelSelection: next,
                  }),
                );
              } else {
                updateSettings({ sourceControlWriterModelSelection: next });
              }
            }}
            aria-label="Use a dedicated source control writer model"
          />
        </>
      }
    />
  );
}

function DiscoverySkeletonRow() {
  return (
    <div className={cn(SETTINGS_GROUP_ROW_CLASS, "px-3.5 py-3")}>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex items-center gap-2">
            <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
              <Skeleton className="size-4.5 rounded-md" />
              <Skeleton
                className="pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background"
                aria-hidden
              />
            </span>
            <Skeleton className="h-4 w-28 rounded-full" />
            <Skeleton className="h-5 w-14 rounded-full" />
          </div>
          <Skeleton className="h-3 w-full max-w-xs rounded-full" />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Skeleton className="h-3.5 w-14 rounded-full" />
        </div>
      </div>
    </div>
  );
}

function SourceControlSectionSkeleton({
  place,
  description,
  headerAction,
}: {
  readonly place: SettingsPlaceId;
  readonly description?: ReactNode;
  readonly headerAction?: ReactNode;
}) {
  return (
    <SettingsSection place={place} description={description} headerAction={headerAction}>
      {SOURCE_CONTROL_SKELETON_ROWS.map((row) => (
        <DiscoverySkeletonRow key={row} />
      ))}
    </SettingsSection>
  );
}

function EmptySourceControlDiscovery({
  description,
  error,
  isPending,
  onScan,
}: {
  readonly description?: ReactNode;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly onScan: () => void;
}) {
  const hasError = error !== null;

  return (
    <SettingsSection title="Server environment" description={description}>
      <Empty className="min-h-88">
        <EmptyMedia variant="icon">
          <GitPullRequestIcon />
        </EmptyMedia>
        <EmptyHeader>
          <EmptyTitle>
            {hasError ? "Could not scan the server environment" : "Nothing detected yet"}
          </EmptyTitle>
          <EmptyDescription>
            {hasError
              ? error
              : "Install Git on the server, add optional hosting integrations or credentials your workspace needs, then rescan."}
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <Button
            size="sm"
            variant="outline"
            className="h-8 gap-1.5 px-3 text-xs"
            onClick={onScan}
            disabled={isPending}
          >
            <RefreshCwIcon className={cn("size-3.5", isPending && "animate-spin")} />
            Scan
          </Button>
        </EmptyContent>
      </Empty>
    </SettingsSection>
  );
}

interface SourceControlScopeProject {
  readonly id: ProjectId;
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly cwd: string;
  readonly disambiguationPath: string | null;
  readonly overrideCount: number;
  /** The project's override, for counting and clearing one tab's keys. */
  readonly override: SourceControlProjectOverride | undefined;
}

function splitPathSegments(cwd: string): string[] {
  return cwd.split(/[/\\]+/).filter((segment) => segment.length > 0);
}

function buildDuplicateProjectPathHints(
  projects: ReadonlyArray<{ readonly id: ProjectId; readonly name: string; readonly cwd: string }>,
): ReadonlyMap<ProjectId, string> {
  const byName = new Map<string, Array<{ readonly id: ProjectId; readonly cwd: string }>>();
  for (const project of projects) {
    const key = project.name.trim().toLowerCase();
    const list = byName.get(key) ?? [];
    list.push({ id: project.id, cwd: project.cwd });
    byName.set(key, list);
  }
  const hints = new Map<ProjectId, string>();
  for (const siblings of byName.values()) {
    if (siblings.length < 2) continue;
    const segmented = siblings.map((entry) => ({
      ...entry,
      segments: splitPathSegments(entry.cwd),
    }));
    for (const entry of segmented) {
      const shortened = shortenHomePath(entry.cwd);
      if (shortened.length <= 32 || entry.segments.length <= 1) {
        hints.set(entry.id, shortened);
        continue;
      }
      let depth = 1;
      while (depth < entry.segments.length) {
        const candidate = entry.segments.slice(-depth).join("/");
        const collides = segmented.some(
          (other) => other.id !== entry.id && other.segments.slice(-depth).join("/") === candidate,
        );
        if (!collides) break;
        depth += 1;
      }
      const suffix = entry.segments.slice(-depth).join("/");
      hints.set(entry.id, depth < entry.segments.length ? `.../${suffix}` : shortened);
    }
  }
  return hints;
}

interface SourceControlScopeMachineGroup {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPrimary: boolean;
  readonly connectionState: SavedEnvironmentConnectionState;
  readonly projectOverridesSupported: boolean;
  readonly projects: ReadonlyArray<SourceControlScopeProject>;
}

function ScopeMachineGlyph({ isPrimary }: { readonly isPrimary: boolean }) {
  return isPrimary ? (
    <MonitorIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
  ) : (
    <CloudIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
  );
}

function scopeMachineStatusLabel(
  connectionState: SavedEnvironmentConnectionState,
  isPrimary: boolean,
): string | null {
  if (isPrimary || connectionState === "connected") return null;
  if (connectionState === "connecting") return "Connecting";
  return "Offline";
}

function SourceControlScopePicker({
  groups,
  selectedGroup,
  selectedProject,
  showProjects,
  onSelectScope,
}: {
  readonly groups: ReadonlyArray<SourceControlScopeMachineGroup>;
  readonly selectedGroup: SourceControlScopeMachineGroup | null;
  readonly selectedProject: SourceControlScopeProject | null;
  /** Source Control lists computers only: its settings are never a project's. */
  readonly showProjects: boolean;
  readonly onSelectScope: (environmentId: EnvironmentId, projectId: ProjectId | null) => void;
}) {
  const showMachineGroups = groups.length > 1;
  const soleGroup = groups.length === 1 ? (groups[0] ?? null) : null;
  const singleComputerLabel = soleGroup
    ? soleGroup.isPrimary
      ? "This computer"
      : soleGroup.label
    : "This computer";

  const triggerPrimaryLabel = selectedProject
    ? selectedProject.name
    : showMachineGroups && selectedGroup
      ? selectedGroup.label
      : singleComputerLabel;
  const triggerSecondaryLabel = selectedProject
    ? selectedProject.disambiguationPath
      ? showMachineGroups && selectedGroup && !selectedGroup.isPrimary
        ? `${selectedProject.disambiguationPath} · ${selectedGroup.label}`
        : selectedProject.disambiguationPath
      : showMachineGroups && selectedGroup && !selectedGroup.isPrimary
        ? selectedGroup.label
        : null
    : null;

  const renderComputerRow = (group: SourceControlScopeMachineGroup) => {
    const isSelected =
      selectedGroup?.environmentId === group.environmentId && selectedProject === null;
    const statusLabel = scopeMachineStatusLabel(group.connectionState, group.isPrimary);
    return (
      <MenuItem
        data-testid={
          !showMachineGroups || group.isPrimary
            ? "source-control-scope-computer"
            : `source-control-scope-machine-${group.environmentId}`
        }
        className={cn(MENU_PICK_ITEM_CLASS_NAME, isSelected && MENU_PICK_ITEM_SELECTED_CLASS_NAME)}
        onClick={() => onSelectScope(group.environmentId, null)}
      >
        <ScopeMachineGlyph isPrimary={group.isPrimary} />
        <span className="min-w-0 flex-1 truncate">
          {!showMachineGroups
            ? singleComputerLabel
            : group.isPrimary
              ? "This computer"
              : "Computer defaults"}
        </span>
        {statusLabel ? (
          <span className="shrink-0 text-xs text-muted-foreground">{statusLabel}</span>
        ) : null}
      </MenuItem>
    );
  };

  const renderProjectRows = (group: SourceControlScopeMachineGroup) =>
    (showProjects ? group.projects : []).map((project) => (
      <MenuItem
        key={`${group.environmentId}:${project.id}`}
        data-testid={
          showMachineGroups
            ? `source-control-scope-project-${group.environmentId}-${project.id}`
            : `source-control-scope-project-${project.id}`
        }
        title={project.cwd}
        className={cn(
          MENU_PICK_ITEM_CLASS_NAME,
          selectedGroup?.environmentId === group.environmentId &&
            selectedProject?.id === project.id &&
            MENU_PICK_ITEM_SELECTED_CLASS_NAME,
        )}
        onClick={() => onSelectScope(group.environmentId, project.id)}
      >
        <ProjectFavicon
          cwd={project.cwd}
          environmentId={project.environmentId}
          name={project.name}
          className="size-3.5 shrink-0"
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{project.name}</span>
          {project.disambiguationPath ? (
            <span className="block truncate text-xs text-muted-foreground">
              {project.disambiguationPath}
            </span>
          ) : null}
        </span>
        {project.overrideCount > 0 ? (
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {project.overrideCount}
          </span>
        ) : null}
      </MenuItem>
    ));

  return (
    <Menu>
      <MenuTrigger
        data-testid="source-control-scope-trigger"
        aria-label="Source Control settings scope"
        render={
          <Button
            size="sm"
            variant="outline"
            className="min-w-36 max-w-72 justify-start gap-1.5 font-normal"
          />
        }
      >
        {selectedProject ? (
          <ProjectFavicon
            cwd={selectedProject.cwd}
            environmentId={selectedProject.environmentId}
            name={selectedProject.name}
            className="size-3.5 shrink-0"
          />
        ) : (
          <ScopeMachineGlyph isPrimary={selectedGroup ? selectedGroup.isPrimary : true} />
        )}
        <span className="min-w-0 flex-1 truncate text-left">
          <span>{triggerPrimaryLabel}</span>
          {triggerSecondaryLabel ? (
            <span className="ms-1.5 text-xs text-muted-foreground">{triggerSecondaryLabel}</span>
          ) : null}
        </span>
        <DropdownChevron solid />
      </MenuTrigger>
      <MenuPopup align="start" side="bottom" className="min-w-60 max-w-80">
        {showMachineGroups ? (
          groups.map((group, index) => (
            <MenuGroup key={group.environmentId}>
              {index > 0 ? <MenuSeparator /> : null}
              <MenuGroupLabel>{group.label}</MenuGroupLabel>
              {renderComputerRow(group)}
              {renderProjectRows(group)}
            </MenuGroup>
          ))
        ) : soleGroup ? (
          <>
            {renderComputerRow(soleGroup)}
            {showProjects && soleGroup.projects.length > 0 ? <MenuSeparator /> : null}
            {renderProjectRows(soleGroup)}
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

function SourceControlConnectedBody({
  environmentId,
  hostAuthSupported,
  giteaHostAuthSupported,
  gitHubAccountSwitchSupported,
  azureDevOpsHostAuthSupported,
  jiraSupported,
  computerNote,
  showDevicePanelSection,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly hostAuthSupported: boolean;
  readonly giteaHostAuthSupported: boolean;
  readonly gitHubAccountSwitchSupported: boolean;
  readonly azureDevOpsHostAuthSupported: boolean;
  readonly jiraSupported: boolean;
  readonly computerNote: string | undefined;
  readonly showDevicePanelSection: boolean;
}) {
  useSourceControlSetup({ environmentId });
  const discovery = useSourceControlDiscovery({ environmentId });
  const [showOtherProviders, setShowOtherProviders] = useState(false);
  const result = discovery.data ?? EMPTY_DISCOVERY_RESULT;
  const implementedVcs = result.versionControlSystems.filter((item) => item.implemented);
  const hasDiscoveryItems = implementedVcs.length > 0 || result.sourceControlProviders.length > 0;
  const isInitialScanPending = discovery.isPending && discovery.data === null;

  const primaryProviders = result.sourceControlProviders.filter(isPrimarySourceControlProvider);
  const visibleProviders =
    primaryProviders.length > 0 ? primaryProviders : result.sourceControlProviders;
  const collapsedProviders =
    primaryProviders.length > 0
      ? result.sourceControlProviders.filter((item) => !isPrimarySourceControlProvider(item))
      : [];

  const handleScan = () => {
    void refreshSourceControlDiscovery({ environmentId });
  };
  const scanButton = (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-5 rounded-sm p-0 text-muted-foreground hover:text-foreground"
            onClick={handleScan}
            disabled={discovery.isPending}
            aria-label="Rescan server environment"
          >
            <RefreshCwIcon className={cn("size-3", discovery.isPending && "animate-spin")} />
          </Button>
        }
      />
      <TooltipPopup side="top">Rescan Git and hosting integrations</TooltipPopup>
    </Tooltip>
  );

  const gitDiscoveryItem = implementedVcs.find((item) => item.kind === "git");
  const jjDiscoveryItem = implementedVcs.find((item) => item.kind === "jj");
  const scopeSectionKey = environmentId ?? "primary";

  return (
    <Fragment key={scopeSectionKey}>
      {showDevicePanelSection ? (
        <ShownPlace place="sourceControl.panel">
          <SourceControlPanelSection />
        </ShownPlace>
      ) : null}
      {isInitialScanPending ? (
        <>
          <SettingsSection
            place="sourceControl.versionControl"
            description={computerNote}
            headerAction={scanButton}
          >
            <DiscoverySkeletonRow />
            <GitDetailsDisclosure gitDetails={undefined} />
            <JjDetailsDisclosure jjItem={undefined} />
            <FetchIntervalRow />
            <FetchPruneRow />
            <RemoteProtocolRow />
          </SettingsSection>
          <SourceControlSectionSkeleton
            place="sourceControl.providers"
            description={computerNote}
          />
        </>
      ) : hasDiscoveryItems ? (
        <>
          <SettingsSection
            place="sourceControl.versionControl"
            description={computerNote}
            headerAction={scanButton}
          >
            {implementedVcs.map((item) => (
              <Fragment key={`vcs:${item.kind}`}>
                <DiscoveryItemRow
                  item={item}
                  environmentId={environmentId}
                  hostAuthSupported={hostAuthSupported}
                  giteaHostAuthSupported={giteaHostAuthSupported}
                  gitHubAccountSwitchSupported={gitHubAccountSwitchSupported}
                  azureDevOpsHostAuthSupported={azureDevOpsHostAuthSupported}
                />
              </Fragment>
            ))}
            <GitDetailsDisclosure gitDetails={gitDiscoveryItem?.gitDetails} />
            {jjDiscoveryItem !== undefined || result.versionControlSystems.length === 0 ? (
              <JjDetailsDisclosure jjItem={jjDiscoveryItem} />
            ) : null}
            <FetchIntervalRow />
            <FetchPruneRow />
            <RemoteProtocolRow />
          </SettingsSection>

          {result.sourceControlProviders.length > 0 ? (
            <SettingsSection place="sourceControl.providers" description={computerNote}>
              {visibleProviders.map((item) => (
                <DiscoveryItemRow
                  key={`provider:${item.kind}`}
                  item={item}
                  environmentId={environmentId}
                  hostAuthSupported={hostAuthSupported}
                  giteaHostAuthSupported={giteaHostAuthSupported}
                  gitHubAccountSwitchSupported={gitHubAccountSwitchSupported}
                  azureDevOpsHostAuthSupported={azureDevOpsHostAuthSupported}
                />
              ))}
              {collapsedProviders.length > 0 ? (
                <>
                  <button
                    type="button"
                    aria-expanded={showOtherProviders}
                    onClick={() => setShowOtherProviders((open) => !open)}
                    className={cn(
                      SETTINGS_GROUP_ROW_CLASS,
                      "flex w-full items-center justify-between gap-3 px-3.5 py-2.5 text-left transition-colors hover:bg-muted/40 focus-ring",
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2 text-[13px] font-medium text-foreground">
                      <ChevronRightIcon
                        className={cn(
                          "size-3.5 shrink-0 text-muted-foreground transition-transform",
                          showOtherProviders && "rotate-90",
                        )}
                        aria-hidden
                      />
                      <span className="shrink-0">Other providers</span>
                      <span className="truncate font-normal text-muted-foreground">
                        {collapsedProviders.map((provider) => provider.label).join(", ")}
                      </span>
                    </span>
                    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                      {collapsedProviders.length}
                    </span>
                  </button>
                  {showOtherProviders
                    ? collapsedProviders.map((item) => (
                        <DiscoveryItemRow
                          key={`provider:${item.kind}`}
                          item={item}
                          environmentId={environmentId}
                          hostAuthSupported={hostAuthSupported}
                          giteaHostAuthSupported={giteaHostAuthSupported}
                          gitHubAccountSwitchSupported={gitHubAccountSwitchSupported}
                          azureDevOpsHostAuthSupported={azureDevOpsHostAuthSupported}
                        />
                      ))
                    : null}
                </>
              ) : null}
            </SettingsSection>
          ) : null}
        </>
      ) : (
        <>
          <SettingsSection place="sourceControl.versionControl" description={computerNote}>
            <GitDetailsDisclosure gitDetails={undefined} />
            <JjDetailsDisclosure jjItem={undefined} />
            <FetchIntervalRow />
            <FetchPruneRow />
            <RemoteProtocolRow />
          </SettingsSection>
          <EmptySourceControlDiscovery
            description={computerNote}
            error={discovery.error}
            isPending={discovery.isPending}
            onScan={handleScan}
          />
        </>
      )}
      {jiraSupported && environmentId !== null ? (
        <IssueTrackersSection environmentId={environmentId} description={computerNote} />
      ) : null}
    </Fragment>
  );
}

/** What one Code tab draws for the computer or project picked. */
interface CodeSettingsBodyProps {
  readonly environmentId: EnvironmentId | null;
  readonly projectId: ProjectId | null;
  readonly computerNote: string | undefined;
}

function CommitsSettingsBody({ environmentId, projectId, computerNote }: CodeSettingsBodyProps) {
  return (
    <Fragment key={`${environmentId ?? "primary"}:${projectId ?? "computer"}`}>
      <CommitsAndBranchesSection projectId={projectId} description={computerNote} />
      <ReviewsAndPullRequestsSection projectId={projectId} description={computerNote} />
      <AgentGitRulesSection projectId={projectId} description={computerNote} />
    </Fragment>
  );
}

function WorktreesSettingsBody({ environmentId, projectId, computerNote }: CodeSettingsBodyProps) {
  return (
    <Fragment key={`${environmentId ?? "primary"}:${projectId ?? "computer"}`}>
      <NewWorktreesSection projectId={projectId} description={computerNote} />
      {projectId === null ? <WorktreeCleanupSection description={computerNote} /> : null}
    </Fragment>
  );
}

/**
 * The computer and project a Code tab shows (codeSettingsScope.ts). The pick
 * is shared by all three tabs; this works out which one applies here, from a
 * link's arrival, the stored pick, or this computer, and keeps an arrival's
 * pick once it has settled so the next Code tab opens on it.
 */
function useCodeSettingsScope(tab: CodeSettingsTab) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironmentDescriptor();
  const appServerConfig = useServerConfig();
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const machines = useScopeMachines();
  const savedRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const allProjects = useStore(useShallow(selectWorkspaceProjectsAcrossEnvironments));

  const scopeMachineGroups = useMemo<ReadonlyArray<SourceControlScopeMachineGroup>>(() => {
    const projectsByEnv = new Map<EnvironmentId, typeof allProjects>();
    for (const project of allProjects) {
      const list = projectsByEnv.get(project.environmentId) ?? [];
      list.push(project);
      projectsByEnv.set(project.environmentId, list);
    }
    return machines.map((machine) => {
      const savedRuntime = savedRuntimeById[machine.environmentId];
      const descriptor = machine.isPrimary
        ? (primaryEnvironment ?? appServerConfig?.environment ?? null)
        : (savedRuntime?.descriptor ?? savedRuntime?.serverConfig?.environment ?? null);
      const connectionState: SavedEnvironmentConnectionState = machine.isPrimary
        ? appServerConfig !== null
          ? "connected"
          : "connecting"
        : (savedRuntime?.connectionState ?? "disconnected");
      const machineSettings = machine.isPrimary
        ? (appServerConfig?.settings ?? DEFAULT_UNIFIED_SETTINGS)
        : (savedRuntime?.serverConfig?.settings ?? DEFAULT_UNIFIED_SETTINGS);
      const projectOverridesSupported =
        descriptor?.capabilities.sourceControlProjectOverrides === true;
      const machineProjects = projectsByEnv.get(machine.environmentId) ?? [];
      const sortedProjects = projectOverridesSupported ? sortByName(machineProjects) : [];
      const disambiguationPaths = buildDuplicateProjectPathHints(sortedProjects);
      return {
        environmentId: machine.environmentId,
        label: machine.label,
        isPrimary: machine.isPrimary,
        connectionState,
        projectOverridesSupported,
        projects: sortedProjects.map((project) => {
          const override = getSourceControlProjectOverride(machineSettings, project.id);
          return {
            id: project.id,
            environmentId: project.environmentId,
            name: project.name,
            cwd: project.cwd,
            disambiguationPath: disambiguationPaths.get(project.id) ?? null,
            overrideCount: countSourceControlProjectOverrides(override),
            override,
          };
        }),
      };
    });
  }, [allProjects, appServerConfig, machines, primaryEnvironment, savedRuntimeById]);

  const defaultEnvironmentId: EnvironmentId | null =
    primaryEnvironmentId ??
    activeEnvironmentId ??
    appServerConfig?.environment.environmentId ??
    scopeMachineGroups[0]?.environmentId ??
    null;

  // Honor both direct `?environment=&project=` links and `#place=` arrivals
  // synchronously so computer-scope rows never flash or steal the `#place=` highlight.
  const arrivalHash = useLocation({ select: (location) => location.hash });
  const urlScopeKey = useSearch({
    strict: false,
    select: (search) => {
      const record = search as Record<string, unknown>;
      const environment =
        typeof record["environment"] === "string" && record["environment"].length > 0
          ? record["environment"]
          : "";
      const project =
        typeof record["project"] === "string" && record["project"].length > 0
          ? record["project"]
          : "";
      return environment.length === 0 && project.length === 0 ? null : `${environment}\n${project}`;
    },
  });
  const arrivalKey = `${urlScopeKey ?? ""}\n${arrivalHash}`;
  const requestedEnvironmentId = urlScopeKey === null ? null : urlScopeKey.split("\n")[0] || null;
  const requestedProject = urlScopeKey === null ? null : urlScopeKey.split("\n")[1] || null;
  const arrivalPlaceId = useMemo(() => placeIdFromArrivalHash(arrivalHash), [arrivalHash]);
  const arrivalTargetsDeviceOnly =
    arrivalPlaceId !== null && DEVICE_ONLY_SOURCE_CONTROL_PLACES.has(arrivalPlaceId);
  const arrivalTargetsComputerOnly =
    arrivalPlaceId !== null && COMPUTER_ONLY_SOURCE_CONTROL_PLACES.has(arrivalPlaceId);

  const storedChoice = useCodeSettingsScopeStore((state) => state.choice);
  const setStoredChoice = useCodeSettingsScopeStore((state) => state.setChoice);
  const scopeSource = resolveCodeScopeSource({
    stored: storedChoice,
    arrivalKey,
    urlHasArrival: urlScopeKey !== null || arrivalPlaceId !== null,
  });
  const usesStoredChoice = scopeSource === "stored" && storedChoice !== null;

  const requestedMachineGroup = useMemo(() => {
    if (requestedEnvironmentId === null) {
      return defaultEnvironmentId === null
        ? null
        : (scopeMachineGroups.find((group) => group.environmentId === defaultEnvironmentId) ??
            null);
    }
    return (
      scopeMachineGroups.find((group) => group.environmentId === requestedEnvironmentId) ?? null
    );
  }, [defaultEnvironmentId, requestedEnvironmentId, scopeMachineGroups]);

  const requestedEnvironmentMissing =
    !usesStoredChoice &&
    !arrivalTargetsDeviceOnly &&
    requestedEnvironmentId !== null &&
    scopeMachineGroups.length > 0 &&
    requestedMachineGroup === null;

  const selectedEnvironmentId: EnvironmentId | null = usesStoredChoice
    ? storedChoice.environmentId
    : arrivalTargetsDeviceOnly
      ? defaultEnvironmentId
      : (requestedMachineGroup?.environmentId ?? defaultEnvironmentId);

  const selectedGroup = useMemo(
    () =>
      selectedEnvironmentId === null
        ? null
        : (scopeMachineGroups.find((group) => group.environmentId === selectedEnvironmentId) ??
          null),
    [scopeMachineGroups, selectedEnvironmentId],
  );

  const selectedServer = useComputerServerSettings(selectedEnvironmentId);
  const selectedBootstrapComplete = useStore((state) =>
    selectedEnvironmentId === null
      ? false
      : selectEnvironmentState(state, selectedEnvironmentId).bootstrapComplete,
  );
  const selectedProjectOverridesSupported =
    selectedServer.descriptor?.capabilities.sourceControlProjectOverrides === true;

  const urlTargetsProject =
    !usesStoredChoice &&
    !arrivalTargetsDeviceOnly &&
    !arrivalTargetsComputerOnly &&
    !requestedEnvironmentMissing &&
    requestedProject !== null;

  const urlMatchedProjectId = useMemo(() => {
    if (!urlTargetsProject || !selectedProjectOverridesSupported || requestedProject === null) {
      return null;
    }
    const projects = selectedGroup?.projects ?? [];
    const byId = projects.find((project) => project.id === requestedProject);
    if (byId) return byId.id;
    const byCwd = projects.filter((project) =>
      areFilesystemPathsEqual(project.cwd, requestedProject),
    );
    return byCwd.length === 1 ? byCwd[0]!.id : null;
  }, [
    requestedProject,
    selectedGroup?.projects,
    selectedProjectOverridesSupported,
    urlTargetsProject,
  ]);

  const isWaitingForRequestedProject =
    urlTargetsProject &&
    urlMatchedProjectId === null &&
    (!selectedServer.isConfigReady ||
      selectedServer.descriptor === null ||
      (selectedProjectOverridesSupported && !selectedBootstrapComplete));

  const requestedProjectMissing =
    urlTargetsProject &&
    urlMatchedProjectId === null &&
    selectedServer.isConfigReady &&
    selectedProjectOverridesSupported &&
    selectedBootstrapComplete;

  // The project the pick holds, whether or not this tab offers projects.
  const pickedProjectId: ProjectId | null = usesStoredChoice
    ? storedChoice.projectId
    : arrivalTargetsDeviceOnly || arrivalTargetsComputerOnly
      ? null
      : urlMatchedProjectId;

  // An arrival's pick, once it has settled, becomes the stored one, so the
  // other Code tabs open on it. A computer or project the address named but
  // this app doesn't know is not kept: those tabs open on this computer.
  const arrivalSettled = isCodeScopeArrivalSettled({
    scopeSource,
    selectedEnvironmentId,
    arrivalTargetsDeviceOnly,
    requestedEnvironmentId,
    requestedEnvironmentFound: requestedMachineGroup !== null,
    requestedEnvironmentMissing,
    isWaitingForRequestedProject,
    requestedProjectMissing,
  });
  useEffect(() => {
    if (!arrivalSettled) return;
    setStoredChoice({
      environmentId: selectedEnvironmentId,
      projectId: pickedProjectId,
      arrivalKey,
    });
  }, [arrivalKey, arrivalSettled, pickedProjectId, selectedEnvironmentId, setStoredChoice]);

  const offersProjects = tab !== "sourceControl";
  const selectedProject = useMemo(
    () =>
      !offersProjects || pickedProjectId === null || selectedGroup === null
        ? null
        : (selectedGroup.projects.find((project) => project.id === pickedProjectId) ?? null),
    [offersProjects, pickedProjectId, selectedGroup],
  );

  const handleSelectScope = (environmentId: EnvironmentId, projectId: ProjectId | null) => {
    // Source Control picks a computer only; a project picked on another tab
    // stays while it is on that computer.
    const keptProjectId =
      !offersProjects && environmentId === selectedEnvironmentId ? pickedProjectId : projectId;
    setStoredChoice({ environmentId, projectId: keptProjectId, arrivalKey });
  };

  const showScopeBar = offersProjects
    ? scopeMachineGroups.length > 1 ||
      (selectedProjectOverridesSupported && (selectedGroup?.projects.length ?? 0) > 0)
    : scopeMachineGroups.length > 1;
  const selectedComputerLabel =
    selectedGroup?.label ?? selectedServer.descriptor?.label ?? "this computer";
  const isViewingLinkedComputer =
    !selectedServer.isPrimaryBackend && selectedEnvironmentId !== null;
  const tabOverrideKeys = presentTabOverrideKeys(selectedProject?.override, tab);

  const scopeStatusText = (() => {
    if (requestedEnvironmentMissing) {
      return "Computer not found. Showing defaults for this computer.";
    }
    if (isViewingLinkedComputer && !selectedServer.isConfigReady) {
      if (selectedServer.connectionState === "connecting") {
        return `Connecting to ${selectedComputerLabel}...`;
      }
      if (selectedServer.isConfigStale && selectedServer.isConnected) {
        return `Syncing settings from ${selectedComputerLabel}...`;
      }
      return `${selectedComputerLabel} is not connected.`;
    }
    if (selectedProject === null) {
      if (requestedProjectMissing && offersProjects) {
        return isViewingLinkedComputer
          ? `Project not found. Showing defaults for all projects on ${selectedComputerLabel}.`
          : "Project not found. Showing defaults for all projects on this computer.";
      }
      if (!offersProjects) {
        return isViewingLinkedComputer
          ? `Git and sign-ins on ${selectedComputerLabel}.`
          : "Git and sign-ins on this computer.";
      }
      return isViewingLinkedComputer
        ? `Defaults for all projects on ${selectedComputerLabel}.`
        : "Defaults for all projects on this computer.";
    }
    return describeProjectScopeOverrides({
      tabCount: tabOverrideKeys.length,
      totalCount: selectedProject.overrideCount,
      computerLabel: isViewingLinkedComputer ? selectedComputerLabel : null,
    });
  })();

  return {
    primaryEnvironmentId,
    scopeMachineGroups,
    selectedGroup,
    selectedEnvironmentId,
    selectedProject,
    selectedServer,
    offersProjects,
    showScopeBar,
    scopeStatusText,
    tabOverrideKeys,
    selectedComputerLabel,
    isViewingLinkedComputer,
    isWaitingForRequestedProject,
    handleSelectScope,
  };
}

type CodeSettingsScope = ReturnType<typeof useCodeSettingsScope>;

/**
 * The picker under a Code tab's title, with what it shows in words and, for a
 * project with overrides on this tab, Reset all (which clears only this tab's).
 */
function CodeSettingsScopeBar({ scope }: { readonly scope: CodeSettingsScope }) {
  const { selectedProject, selectedServer, tabOverrideKeys } = scope;
  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
      <div className="flex flex-wrap items-center gap-2.5">
        <SourceControlScopePicker
          groups={scope.scopeMachineGroups}
          selectedGroup={scope.selectedGroup}
          selectedProject={selectedProject}
          showProjects={scope.offersProjects}
          onSelectScope={scope.handleSelectScope}
        />
        <span className="text-xs text-muted-foreground">{scope.scopeStatusText}</span>
      </div>
      {selectedProject !== null && tabOverrideKeys.length > 0 && selectedServer.isConfigReady ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          className="text-muted-foreground hover:text-foreground"
          onClick={() =>
            selectedServer.updateSettings(
              buildSourceControlProjectOverridePatch(selectedProject.id, {
                clear: [...tabOverrideKeys],
              }),
            )
          }
        >
          Reset all
        </Button>
      ) : null}
    </div>
  );
}

const CODE_TAB_PATHS = {
  sourceControl: "/settings/source-control",
  commits: "/settings/commits",
  worktrees: "/settings/worktrees",
} as const satisfies Record<CodeSettingsTab, string>;

/**
 * One Code tab: its title, the shared picker, then either a linked computer's
 * waiting state or the tab's body for what is picked.
 */
function CodeSettingsPanel({
  tab,
  surface,
  children,
}: {
  readonly tab: CodeSettingsTab;
  readonly surface: SettingsSurface | undefined;
  readonly children: (input: {
    readonly scope: CodeSettingsScope;
    readonly computerNote: string | undefined;
    readonly effectiveSurface: SettingsSurface;
  }) => ReactNode;
}) {
  const inheritedSurface = useSettingsSurface();
  const effectiveSurface = surface ?? inheritedSurface;
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const scope = useCodeSettingsScope(tab);
  const { selectedEnvironmentId, selectedServer, selectedComputerLabel } = scope;

  useEffect(
    () =>
      subscribeSourceControlAuthChanges((changedEnvironmentId) => {
        evictPullRequestQueriesForEnvironment(queryClient, changedEnvironmentId);
        evictIssueQueriesForEnvironment(queryClient, changedEnvironmentId);
      }),
    [queryClient],
  );

  const computerNote = scope.isViewingLinkedComputer
    ? `Changes apply to ${selectedComputerLabel}.`
    : effectiveSurface === "phone"
      ? PAIRED_COMPUTER_NOTE
      : undefined;

  return (
    <SettingsSurfaceContext.Provider value={effectiveSurface}>
      <SourceControlSettingsEnvironmentContext.Provider value={selectedEnvironmentId}>
        <SettingsPageContainer>
          <div className={scope.showScopeBar ? "space-y-4" : undefined}>
            <SettingsPageHeader section={CODE_TAB_PATHS[tab]} />
            {scope.showScopeBar ? <CodeSettingsScopeBar scope={scope} /> : null}
          </div>
          {scope.isViewingLinkedComputer && !selectedServer.isConfigReady ? (
            <SettingsSection title={selectedComputerLabel}>
              <SettingsRow
                title={
                  selectedServer.connectionState === "connecting"
                    ? `Connecting to ${selectedComputerLabel}...`
                    : selectedServer.isConfigStale && selectedServer.isConnected
                      ? `Syncing settings from ${selectedComputerLabel}...`
                      : `${selectedComputerLabel} is not connected`
                }
                description={
                  selectedServer.connectionState === "connecting" ||
                  (selectedServer.isConfigStale && selectedServer.isConnected)
                    ? "Waiting for the latest Source Control settings from this computer before allowing edits."
                    : "Connect this computer in Fleet to view or change its Source Control tools and settings."
                }
                control={
                  selectedEnvironmentId !== null ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        void navigate({
                          to: "/fleet/$environmentId",
                          params: { environmentId: selectedEnvironmentId },
                        })
                      }
                    >
                      Open in Fleet
                    </Button>
                  ) : null
                }
              />
            </SettingsSection>
          ) : scope.isWaitingForRequestedProject ? (
            <p className="text-xs text-muted-foreground">Loading project settings...</p>
          ) : (
            children({ scope, computerNote, effectiveSurface })
          )}
        </SettingsPageContainer>
      </SourceControlSettingsEnvironmentContext.Provider>
    </SettingsSurfaceContext.Provider>
  );
}

/** Settings › Source Control: Git on the picked computer, and its host sign-ins. */
export function SourceControlSettingsPanel({ surface }: { readonly surface?: SettingsSurface }) {
  return (
    <CodeSettingsPanel tab="sourceControl" surface={surface}>
      {({ scope, computerNote, effectiveSurface }) => {
        const descriptor = scope.selectedServer.descriptor;
        return (
          <SourceControlConnectedBody
            key={scope.selectedEnvironmentId ?? "primary"}
            environmentId={
              scope.selectedServer.isPrimaryBackend
                ? scope.primaryEnvironmentId
                : scope.selectedEnvironmentId
            }
            hostAuthSupported={descriptor?.capabilities.sourceControlHostAuth === true}
            giteaHostAuthSupported={descriptor?.capabilities.giteaHostAuth === true}
            gitHubAccountSwitchSupported={descriptor?.capabilities.gitHubAccountSwitch === true}
            azureDevOpsHostAuthSupported={descriptor?.capabilities.azureDevOpsHostAuth === true}
            jiraSupported={descriptor?.capabilities.issuesJira === true}
            computerNote={computerNote}
            showDevicePanelSection={
              scope.selectedServer.isPrimaryBackend || effectiveSurface === "phone"
            }
          />
        );
      }}
    </CodeSettingsPanel>
  );
}

/** Settings › Commits & pull requests: for the picked computer, or one of its projects. */
export function CommitsSettingsPanel({ surface }: { readonly surface?: SettingsSurface }) {
  return (
    <CodeSettingsPanel tab="commits" surface={surface}>
      {({ scope, computerNote }) => (
        <CommitsSettingsBody
          environmentId={scope.selectedEnvironmentId}
          projectId={scope.selectedProject?.id ?? null}
          computerNote={computerNote}
        />
      )}
    </CodeSettingsPanel>
  );
}

/** Settings › Worktrees: for the picked computer, or one of its projects. */
export function WorktreesSettingsPanel({ surface }: { readonly surface?: SettingsSurface }) {
  return (
    <CodeSettingsPanel tab="worktrees" surface={surface}>
      {({ scope, computerNote }) => (
        <WorktreesSettingsBody
          environmentId={scope.selectedEnvironmentId}
          projectId={scope.selectedProject?.id ?? null}
          computerNote={computerNote}
        />
      )}
    </CodeSettingsPanel>
  );
}
