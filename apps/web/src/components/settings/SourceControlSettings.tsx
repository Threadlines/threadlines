import { ChevronRightIcon, GitPullRequestIcon, RefreshCwIcon } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation } from "@tanstack/react-router";
import * as Duration from "effect/Duration";
import * as Option from "effect/Option";
import { Fragment, type ReactNode, useEffect, useState } from "react";
import {
  PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS,
  SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS,
  SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS,
  SOURCE_CONTROL_REMOTE_PROTOCOL_LABELS,
  SOURCE_CONTROL_WRITING_STYLE_LABELS,
  WORKTREE_SUBMODULES_LABELS,
  type SettingsPlaceId,
} from "@threadlines/shared/appPlaces";
import {
  buildWorkBranchName,
  normalizeBranchPrefix,
  validateCustomGitBinaryPath,
  validateWorktreesDirectory,
  type WorktreesDirectoryPlatform,
} from "@threadlines/shared/git";
import { createModelSelection } from "@threadlines/shared/model";
import {
  ProviderInstanceId,
  type EnvironmentId,
  type GitDiscoveryDetails,
  type ModelSelection,
  type PullRequestAutoFixDefaultMode,
  type SourceControlCloneProtocol,
  type SourceControlDefaultBranchPushPolicy,
  type SourceControlDefaultCommitAction,
  type SourceControlProviderKind,
  type SourceControlDiscoveryResult,
  type SourceControlProviderAccount,
  type SourceControlProviderAuth,
  type SourceControlProviderDiscoveryItem,
  type VcsDriverKind,
  type VcsDiscoveryItem,
  type WorktreeSubmodulesMode,
} from "@threadlines/contracts";
import {
  DEFAULT_PULL_REQUEST_AUTO_FIX_MAX_ROUNDS,
  DEFAULT_UNIFIED_SETTINGS,
  PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MAX,
  PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MIN,
  type SourceControlWritingStyleMode,
} from "@threadlines/contracts/settings";

import { placeIdFromArrivalHash } from "../../appPlaceLinks";
import { usePrimaryEnvironmentDescriptor } from "../../environments/primary";
import { usePrimaryEnvironmentId } from "../../environments/primary/context";
import { updateSettingsAndPersist, useSettings, useUpdateSettings } from "../../hooks/useSettings";
import { ensureLocalApi, readLocalApi } from "../../localApi";
import {
  resolveAppModelSelectionState,
  resolveSourceControlWriterModelSelectionState,
} from "../../modelSelection";
import { canRunOnComputer } from "../../newThreadDefaults";
import { deriveDisplayProviderInstanceEntries } from "../../providerInstances";
import { applySettingsUpdated, useServerProviders } from "../../rpc/serverState";
import { cn } from "../../lib/utils";
import { evictIssueQueriesForEnvironment } from "../../lib/issuesReactQuery";
import { evictPullRequestQueriesForEnvironment } from "../../lib/pullRequestsReactQuery";
import {
  clearBitbucketCredentials,
  refreshSourceControlDiscovery,
  signOutSourceControlHost,
  subscribeSourceControlAuthChanges,
  useSourceControlDiscovery,
  useSourceControlSetup,
} from "../../lib/sourceControlDiscoveryState";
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
import { Skeleton } from "../ui/skeleton";
import {
  NumberField,
  NumberFieldDecrement,
  NumberFieldGroup,
  NumberFieldIncrement,
  NumberFieldInput,
} from "../ui/number-field";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { DraftTextarea } from "../ui/draft-textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ModelSelectionControl,
  TextGenerationModelControl,
  textGenerationInstanceEntries,
} from "./TextGenerationModelControl";
import {
  AzureDevOpsIcon,
  BitbucketIcon,
  GitHubIcon,
  GitIcon,
  GitLabIcon,
  type Icon,
} from "../Icons";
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
import { CompactVersionAdvisory, SourceControlToolProgress } from "./CompactVersionAdvisory";
import { GitHubSignInAction, GitHubSignInStatus } from "./GitHubSignInAction";
import {
  BitbucketCredentialsDialog,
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
};

const VCS_ICONS: Partial<Record<VcsDriverKind, Icon>> = {
  git: GitIcon,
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
    const hasInlineHostAuthAction =
      hostAuthSupported &&
      (item.kind === "github" ||
        item.kind === "gitlab" ||
        (item.kind === "bitbucket" && !isBitbucketEnvManaged));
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

function itemSummary({
  item,
  auth,
  authAccount,
  hostAuthSupported,
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  readonly auth: SourceControlProviderAuth | null;
  readonly authAccount: string | null;
  readonly hostAuthSupported: boolean;
}) {
  if (item.status !== "available") {
    return <span>Not available on this server: {item.installHint}</span>;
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
      const authenticatedCount = accounts.filter(
        (entry) => entry.status === "authenticated",
      ).length;
      if (authenticatedCount > 0) {
        return (
          <span>
            {authenticatedCount === 1
              ? "Signed in on 1 host."
              : `Signed in on ${authenticatedCount} hosts.`}
          </span>
        );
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
      return <span>{item.installHint}</span>;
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
      return (
        <span>
          {item.label} is not authenticated on this server. Sign in or configure credentials using
          the <code className="rounded bg-muted px-1 py-px text-[11px]">{item.executable}</code>{" "}
          tool on the server host to enable pull request features.
        </span>
      );
    }
    return (
      <span>
        Could not verify {item.label}. {item.installHint}
      </span>
    );
  }

  return <span>Ready for local repositories and worktrees.</span>;
}

function ProviderAccountList({
  provider,
  accounts,
  hostAuthSupported,
  busyKey,
  onSignOut,
  onDisconnectBitbucket,
}: {
  readonly provider: SourceControlProviderKind;
  readonly accounts: ReadonlyArray<SourceControlProviderAccount>;
  readonly hostAuthSupported: boolean;
  readonly busyKey: string | null;
  readonly onSignOut: (entry: SourceControlProviderAccount) => void;
  readonly onDisconnectBitbucket: () => void;
}) {
  if (accounts.length === 0) return null;

  return (
    <ul className="mt-2 space-y-1.5 pl-7" aria-label="Configured hosts">
      {accounts.map((entry) => {
        const account = optionLabel(entry.account);
        const detail = optionLabel(entry.detail);
        const entryKey = `${entry.host}:${account ?? ""}`;
        const isBusy = busyKey === entryKey || busyKey === "bitbucket";
        const canSignOutCli =
          hostAuthSupported &&
          (provider === "github" || provider === "gitlab") &&
          entry.source !== "env";
        const canDisconnectBitbucket =
          hostAuthSupported && provider === "bitbucket" && entry.source === "saved";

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
              <span className="truncate font-mono text-[12px] text-foreground">{entry.host}</span>
              {account ? (
                <RedactedAccount account={account} />
              ) : entry.authType === "access-token" ? (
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
            {canSignOutCli ? (
              <Button
                type="button"
                size="xs"
                variant="ghost"
                className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                disabled={busyKey !== null}
                aria-label={
                  account ? `Sign out ${account} from ${entry.host}` : `Sign out of ${entry.host}`
                }
                onClick={() => onSignOut(entry)}
              >
                {isBusy ? "Signing out…" : "Sign out"}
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
                {isBusy ? "Disconnecting…" : "Disconnect"}
              </Button>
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
}: {
  readonly item: VcsDiscoveryItem | SourceControlProviderDiscoveryItem;
  readonly environmentId?: EnvironmentId | null;
  readonly hostAuthSupported: boolean;
}) {
  const { githubAuth } = useSourceControlSetup({ environmentId });
  const [githubDialogOpen, setGitHubDialogOpen] = useState(false);
  const [gitlabDialogOpen, setGitLabDialogOpen] = useState(false);
  const [bitbucketDialogOpen, setBitbucketDialogOpen] = useState(false);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const version = optionLabel(item.version);
  const auth = isProviderDiscoveryItem(item) ? item.auth : null;
  const authAccount = auth ? optionLabel(auth.account) : null;
  const accounts = auth?.accounts ?? [];
  const statusLabel = itemStatusLabel(item, hostAuthSupported);
  const githubBrowserRunning =
    isProviderDiscoveryItem(item) &&
    item.kind === "github" &&
    item.status === "available" &&
    githubAuth.status === "running";
  const showGitHubSignInAction =
    isProviderDiscoveryItem(item) &&
    item.kind === "github" &&
    item.status === "available" &&
    (item.auth.status !== "authenticated" || (githubBrowserRunning && hostAuthSupported));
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

  const hasGitHubCloudSignedIn =
    isProviderDiscoveryItem(item) &&
    item.kind === "github" &&
    (accounts.some((entry) => entry.host === "github.com" && entry.status === "authenticated") ||
      (accounts.length === 0 &&
        item.auth.status === "authenticated" &&
        optionLabel(item.auth.host) === "github.com"));

  const hasGitLabCloudSignedIn =
    isProviderDiscoveryItem(item) &&
    item.kind === "gitlab" &&
    (accounts.some((entry) => entry.host === "gitlab.com" && entry.status === "authenticated") ||
      (accounts.length === 0 &&
        item.auth.status === "authenticated" &&
        optionLabel(item.auth.host) === "gitlab.com"));

  const handleSignOut = (entry: SourceControlProviderAccount) => {
    if (!isProviderDiscoveryItem(item) || (item.kind !== "github" && item.kind !== "gitlab")) {
      return;
    }
    const account = optionLabel(entry.account);
    const entryKey = `${entry.host}:${account ?? ""}`;
    setBusyKey(entryKey);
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

  return (
    <div className={SETTINGS_GROUP_ROW_CLASS}>
      <div className="px-3.5 py-2.5">
        <div
          className={cn(
            "flex gap-3",
            showGitHubSignInAction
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
              ) : item.kind === "git" || item.kind === "github" ? (
                <SourceControlToolProgress
                  target={item.kind === "git" ? "git" : "github-cli"}
                  environmentId={environmentId}
                />
              ) : null}
            </div>
            <p className="flex min-w-0 flex-wrap items-center gap-x-1 text-[12.5px] text-muted-foreground">
              {itemSummary({ item, auth, authAccount, hostAuthSupported })}
            </p>
          </div>
          <div
            className={cn(
              "flex shrink-0 flex-wrap items-center gap-2",
              showGitHubSignInAction
                ? "w-full sm:w-auto sm:justify-end"
                : "justify-end pt-0.5 sm:pt-0",
            )}
          >
            {isProviderDiscoveryItem(item) &&
            item.kind === "github" &&
            item.auth.status === "authenticated" ? (
              <GitHubSignInStatus environmentId={environmentId} />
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
            {showGitHubHostButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={
                  item.auth.status === "authenticated"
                    ? "Add GitHub host"
                    : "Sign in to GitHub Enterprise or with a token"
                }
                onClick={() => {
                  setActionError(null);
                  setGitHubDialogOpen(true);
                }}
              >
                {item.auth.status === "authenticated" ? "Add host" : "Other host"}
              </Button>
            ) : null}
            {showGitLabAuthButton ? (
              <Button
                type="button"
                size="xs"
                variant="outline"
                aria-label={
                  item.auth.status === "authenticated" ? "Add GitLab host" : "Sign in to GitLab"
                }
                onClick={() => {
                  setActionError(null);
                  setGitLabDialogOpen(true);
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
            busyKey={busyKey}
            onSignOut={handleSignOut}
            onDisconnectBitbucket={handleDisconnectBitbucket}
          />
        ) : null}
        {actionError ? (
          <p role="alert" className="mt-1.5 pl-7 text-xs text-destructive-foreground">
            {actionError}
          </p>
        ) : null}
      </div>
      {isProviderDiscoveryItem(item) && item.kind === "github" && hostAuthSupported ? (
        <GitHubHostAuthDialog
          open={githubDialogOpen}
          onOpenChange={setGitHubDialogOpen}
          environmentId={environmentId}
          defaultHost={hasGitHubCloudSignedIn ? "" : "github.com"}
          isAddingHost={item.auth.status === "authenticated"}
        />
      ) : null}
      {isProviderDiscoveryItem(item) && item.kind === "gitlab" && hostAuthSupported ? (
        <GitLabHostAuthDialog
          open={gitlabDialogOpen}
          onOpenChange={setGitLabDialogOpen}
          environmentId={environmentId}
          defaultHost={hasGitLabCloudSignedIn ? "" : "gitlab.com"}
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
    </div>
  );
}

/**
 * How often Git checks remote branches in the background (Settings › Source
 * Control › Version control), with presets plus a custom seconds fallback.
 */
export function FetchIntervalRow() {
  const automaticGitFetchInterval = useSettings((settings) => settings.automaticGitFetchInterval);
  const { updateSettings } = useUpdateSettings();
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
  const gitBinaryPath = useSettings((settings) => settings.gitBinaryPath);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const [validationError, setValidationError] = useState<string | null>(null);

  const commitPath = (next: string) => {
    const trimmed = next.trim();
    const invalidReason = validateCustomGitBinaryPath(trimmed);
    if (invalidReason !== null) {
      setValidationError(invalidReason);
      return;
    }
    setValidationError(null);
    if (trimmed === gitBinaryPath) return;
    void updateSettingsAndPersist({ gitBinaryPath: trimmed })
      .then(() =>
        refreshSourceControlDiscovery({ environmentId: primaryEnvironmentId, force: true }),
      )
      .catch(() => undefined);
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
        gitBinaryPath.length > 0 ? (
          <SettingResetButton label="Git binary path" onClick={() => commitPath("")} />
        ) : null
      }
      control={
        <DraftInput
          size="sm"
          className="w-full font-mono text-xs sm:w-56"
          value={gitBinaryPath}
          placeholder="git"
          spellCheck={false}
          aria-label="Git binary path"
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
  const gitBinaryPath = useSettings((settings) => settings.gitBinaryPath);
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

export function FetchPruneRow() {
  const gitFetchPrune = useSettings((settings) => settings.gitFetchPrune);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="sourceControl.fetchPrune"
      resetAction={
        gitFetchPrune !== DEFAULT_UNIFIED_SETTINGS.gitFetchPrune ? (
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
  const protocol = useSettings((settings) => settings.sourceControlRemoteProtocol);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="sourceControl.remoteProtocol"
      resetAction={
        protocol !== DEFAULT_UNIFIED_SETTINGS.sourceControlRemoteProtocol ? (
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

const DEFAULT_COMMIT_ACTION_OPTIONS: ReadonlyArray<{
  readonly value: SourceControlDefaultCommitAction;
  readonly label: string;
}> = [
  { value: "commit_push", label: SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS.commit_push },
  { value: "commit", label: SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS.commit },
];

export function DefaultCommitActionRow() {
  const action = useSettings((settings) => settings.sourceControlDefaultCommitAction);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="sourceControl.defaultCommitAction"
      resetAction={
        action !== DEFAULT_UNIFIED_SETTINGS.sourceControlDefaultCommitAction ? (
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
          value={action}
          onValueChange={(value) => {
            if (value === "commit_push" || value === "commit") {
              updateSettings({ sourceControlDefaultCommitAction: value });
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

export function DefaultBranchPushPolicyRow() {
  const policy = useSettings((settings) => settings.sourceControlDefaultBranchPushPolicy);
  const { updateSettings } = useUpdateSettings();
  const selected =
    DEFAULT_BRANCH_PUSH_POLICY_OPTIONS.find((option) => option.value === policy) ??
    DEFAULT_BRANCH_PUSH_POLICY_OPTIONS[0]!;
  return (
    <SettingsRow
      place="sourceControl.defaultBranchPushPolicy"
      description={selected.description}
      resetAction={
        policy !== DEFAULT_UNIFIED_SETTINGS.sourceControlDefaultBranchPushPolicy ? (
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
          value={policy}
          onValueChange={(value) => {
            if (value === "ask" || value === "feature_branch" || value === "allow") {
              updateSettings({ sourceControlDefaultBranchPushPolicy: value });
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

export function BranchPrefixRow() {
  const branchPrefix = useSettings((settings) => settings.sourceControlBranchPrefix);
  const { updateSettings } = useUpdateSettings();
  const normalized = normalizeBranchPrefix(branchPrefix);

  return (
    <SettingsRow
      place="sourceControl.branchPrefix"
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
        branchPrefix.length > 0 ? (
          <SettingResetButton
            label="branch prefix"
            onClick={() => updateSettings({ sourceControlBranchPrefix: "" })}
          />
        ) : null
      }
      control={
        <DraftInput
          size="sm"
          className="w-full font-mono text-xs sm:w-48"
          value={branchPrefix}
          placeholder="e.g. will/"
          spellCheck={false}
          aria-label="Branch prefix"
          onCommit={(next) => {
            const cleaned = next.trim();
            if (cleaned !== branchPrefix) {
              updateSettings({ sourceControlBranchPrefix: cleaned });
            }
          }}
        />
      }
    />
  );
}

export function AutoNameWorktreeBranchesRow() {
  const enabled = useSettings((settings) => settings.sourceControlAutoNameWorktreeBranches);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="sourceControl.autoNameWorktreeBranches"
      resetAction={
        enabled !== DEFAULT_UNIFIED_SETTINGS.sourceControlAutoNameWorktreeBranches ? (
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
          checked={enabled}
          onCheckedChange={(checked) =>
            updateSettings({ sourceControlAutoNameWorktreeBranches: Boolean(checked) })
          }
          aria-label="Auto-name worktree branches"
        />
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

export function WorktreeSubmodulesRow() {
  const mode = useSettings((settings) => settings.worktreeSubmodules);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="sourceControl.worktreeSubmodules"
      resetAction={
        mode !== DEFAULT_UNIFIED_SETTINGS.worktreeSubmodules ? (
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
          value={mode}
          onValueChange={(value) => {
            if (value === "none" || value === "top-level" || value === "recursive") {
              updateSettings({ worktreeSubmodules: value });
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
  const worktreesDirectory = useSettings((settings) => settings.worktreesDirectory);
  const primaryEnvironment = usePrimaryEnvironmentDescriptor();
  const [validationError, setValidationError] = useState<string | null>(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isPickingFolder, setIsPickingFolder] = useState(false);

  const platform: WorktreesDirectoryPlatform =
    primaryEnvironment?.platform.os === "windows"
      ? "windows"
      : primaryEnvironment?.platform.os === "darwin" || primaryEnvironment?.platform.os === "linux"
        ? "posix"
        : "any";
  const canPickFolder = typeof window !== "undefined" && window.desktopBridge !== undefined;

  const commitPath = (next: string) => {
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
    void ensureLocalApi()
      .server.updateSettings({ worktreesDirectory: trimmed })
      .then((updated) => {
        applySettingsUpdated(updated);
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
    if (!canPickFolder || isPickingFolder) {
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
        worktreesDirectory.length > 0 ? (
          <SettingResetButton label="worktrees directory" onClick={() => commitPath("")} />
        ) : null
      }
      control={
        <div className="flex w-full items-center gap-2 sm:w-72">
          <DraftInput
            size="sm"
            className="min-w-0 flex-1 font-mono text-xs"
            value={worktreesDirectory}
            placeholder={
              platform === "windows" ? "~\\.threadlines\\worktrees" : "~/.threadlines/worktrees"
            }
            spellCheck={false}
            aria-label="Worktrees directory"
            disabled={isSaving}
            onCommit={commitPath}
          />
          {canPickFolder ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={isPickingFolder || isSaving}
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

function CommitsAndBranchesSection({ description }: { readonly description?: ReactNode }) {
  return (
    <SettingsSection place="sourceControl.commitsAndBranches" description={description}>
      <DefaultCommitActionRow />
      <DefaultBranchPushPolicyRow />
      <BranchPrefixRow />
      <AutoNameWorktreeBranchesRow />
      <WorktreeSubmodulesRow />
      <ShownPlace place="sourceControl.worktreesDirectory">
        <WorktreesDirectoryRow />
      </ShownPlace>
    </SettingsSection>
  );
}

function unusableReviewModelNote(
  providers: ReturnType<typeof useServerProviders>,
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

export function ReviewModelRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders();
  const instanceEntries = deriveDisplayProviderInstanceEntries(serverProviders);
  const selection = settings.sourceControlReviewModelSelection;
  const firstInstanceId = (instanceEntries.find((entry) => entry.enabled) ?? instanceEntries[0])
    ?.instanceId;
  const unusable = selection === null ? null : unusableReviewModelNote(serverProviders, selection);
  return (
    <SettingsRow
      place="sourceControl.reviewModel"
      description={
        selection === null
          ? "Opens the reviewer picker each time you start a code review from the Source tab."
          : "Starts code reviews directly with this provider and model when it's ready."
      }
      status={unusable}
      resetAction={
        selection !== null ? (
          <SettingResetButton
            label="default code review agent"
            onClick={() => updateSettings({ sourceControlReviewModelSelection: null })}
          />
        ) : null
      }
      control={
        selection !== null || firstInstanceId !== undefined ? (
          <ModelSelectionControl
            selection={
              selection ??
              createModelSelection(firstInstanceId ?? ProviderInstanceId.make("codex"), "")
            }
            settings={settings}
            serverProviders={serverProviders}
            instanceEntries={instanceEntries}
            onSelectionChange={(next) =>
              updateSettings({ sourceControlReviewModelSelection: next })
            }
            leadingChoice={{
              label: "Ask each time",
              description: "Choose a reviewer when starting each code review",
              selected: selection === null,
              onSelect: () => updateSettings({ sourceControlReviewModelSelection: null }),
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
      "Automatically turns on PR auto-fix for GitHub pull requests and GitLab merge requests created in Threadlines, responding to failing checks and merge queue failures only.",
  },
  {
    value: "checks_and_comments",
    label: PULL_REQUEST_AUTO_FIX_DEFAULT_LABELS.checks_and_comments,
    description:
      "Automatically turns on PR auto-fix for GitHub pull requests and GitLab merge requests created in Threadlines, responding to failing checks and new review comments.",
  },
];

export function PullRequestAutoFixDefaultRow() {
  const mode = useSettings((settings) => settings.pullRequestAutoFixDefault);
  const { updateSettings } = useUpdateSettings();
  const selected =
    PR_AUTO_FIX_DEFAULT_OPTIONS.find((option) => option.value === mode) ??
    PR_AUTO_FIX_DEFAULT_OPTIONS[0]!;
  return (
    <SettingsRow
      place="sourceControl.pullRequestAutoFixDefault"
      description={selected.description}
      resetAction={
        mode !== DEFAULT_UNIFIED_SETTINGS.pullRequestAutoFixDefault ? (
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
          value={mode}
          onValueChange={(value) => {
            if (value === "off" || value === "checks" || value === "checks_and_comments") {
              updateSettings({ pullRequestAutoFixDefault: value });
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

export function PullRequestAutoFixMaxRoundsRow() {
  const maxRounds = useSettings((settings) => settings.pullRequestAutoFixMaxRounds);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="sourceControl.pullRequestAutoFixMaxRounds"
      resetAction={
        maxRounds !== DEFAULT_UNIFIED_SETTINGS.pullRequestAutoFixMaxRounds ? (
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
            value={maxRounds}
            min={PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MIN}
            max={PULL_REQUEST_AUTO_FIX_MAX_ROUNDS_MAX}
            step={1}
            size="sm"
            className="w-28"
            onValueChange={(value) =>
              updateSettings({ pullRequestAutoFixMaxRounds: clampAutoFixMaxRounds(value) })
            }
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

export function RemoveAgentCreditsOnMergeRow() {
  const enabled = useSettings((settings) => settings.removeAgentCreditsOnMerge);
  const { updateSettings } = useUpdateSettings();
  return (
    <SettingsRow
      place="sourceControl.removeAgentCreditsOnMerge"
      resetAction={
        enabled !== DEFAULT_UNIFIED_SETTINGS.removeAgentCreditsOnMerge ? (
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
          checked={enabled}
          onCheckedChange={(checked) =>
            updateSettings({ removeAgentCreditsOnMerge: Boolean(checked) })
          }
          aria-label="Strip AI co-author trailers on merge"
        />
      }
    />
  );
}

function ReviewsAndPullRequestsSection({ description }: { readonly description?: ReactNode }) {
  return (
    <SettingsSection place="sourceControl.reviewsAndPullRequests" description={description}>
      <ReviewModelRow />
      <PullRequestAutoFixDefaultRow />
      <PullRequestAutoFixMaxRoundsRow />
      <RemoveAgentCreditsOnMergeRow />
    </SettingsSection>
  );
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

function TextGenerationSection({ description }: { readonly description?: ReactNode }) {
  return (
    <SettingsSection place="sourceControl.textGeneration" description={description}>
      <WritingStyleRow />
      <FollowPrTemplatesRow />
      <WriterModelRow />
    </SettingsSection>
  );
}

function useWritingStyle() {
  const writingStyle = useSettings((settings) => settings.sourceControlWritingStyle);
  const { updateSettings } = useUpdateSettings();
  return {
    writingStyle,
    defaultWritingStyle: DEFAULT_UNIFIED_SETTINGS.sourceControlWritingStyle,
    updateSettings,
  };
}

export function WritingStyleRow() {
  const { writingStyle, defaultWritingStyle, updateSettings } = useWritingStyle();
  const selectedStyleOption =
    WRITING_STYLE_OPTIONS.find((option) => option.value === writingStyle.mode) ??
    WRITING_STYLE_OPTIONS[0];
  const isStyleDirty =
    writingStyle.mode !== defaultWritingStyle.mode ||
    writingStyle.customInstructions !== defaultWritingStyle.customInstructions;
  return (
    <SettingsRow
      place="sourceControl.writingStyle"
      description={selectedStyleOption?.description ?? ""}
      resetAction={
        isStyleDirty ? (
          <SettingResetButton
            label="source control writing style"
            onClick={() =>
              updateSettings({
                sourceControlWritingStyle: {
                  ...writingStyle,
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
          value={writingStyle.mode}
          onValueChange={(value) => {
            if (typeof value === "string" && isWritingStyleMode(value)) {
              updateSettings({ sourceControlWritingStyle: { ...writingStyle, mode: value } });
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
            rows={4}
            value={writingStyle.customInstructions}
            placeholder="Keep titles concise. Use short bullet points in descriptions."
            aria-label="Custom source control writing instructions"
            onCommit={(next) =>
              updateSettings({
                sourceControlWritingStyle: { ...writingStyle, customInstructions: next },
              })
            }
          />
        </div>
      ) : null}
    </SettingsRow>
  );
}

export function FollowPrTemplatesRow() {
  const { writingStyle, defaultWritingStyle, updateSettings } = useWritingStyle();
  return (
    <SettingsRow
      place="sourceControl.followPrTemplates"
      resetAction={
        writingStyle.followPrTemplates !== defaultWritingStyle.followPrTemplates ? (
          <SettingResetButton
            label="follow PR templates"
            onClick={() =>
              updateSettings({
                sourceControlWritingStyle: {
                  ...writingStyle,
                  followPrTemplates: defaultWritingStyle.followPrTemplates,
                },
              })
            }
          />
        ) : null
      }
      control={
        <Switch
          checked={writingStyle.followPrTemplates}
          onCheckedChange={(checked) =>
            updateSettings({
              sourceControlWritingStyle: {
                ...writingStyle,
                followPrTemplates: Boolean(checked),
              },
            })
          }
          aria-label="Follow repository pull request templates"
        />
      }
    />
  );
}

export function WriterModelRow() {
  const settings = useSettings();
  const { updateSettings } = useUpdateSettings();
  const serverProviders = useServerProviders();
  const primarySelection = resolveAppModelSelectionState(settings, serverProviders);
  const writerSelection = resolveSourceControlWriterModelSelectionState(settings, serverProviders);
  const instanceEntries = textGenerationInstanceEntries(serverProviders);
  return (
    <SettingsRow
      place="sourceControl.writerModel"
      control={
        <>
          {writerSelection ? (
            <TextGenerationModelControl
              selection={writerSelection}
              settings={settings}
              serverProviders={serverProviders}
              instanceEntries={instanceEntries}
              onSelectionChange={(nextSelection) => {
                updateSettings({
                  sourceControlWriterModelSelection: resolveAppModelSelectionState(
                    { ...settings, textGenerationModelSelection: nextSelection },
                    serverProviders,
                  ),
                });
              }}
            />
          ) : null}
          <Switch
            checked={writerSelection !== null}
            onCheckedChange={(checked) =>
              updateSettings({
                sourceControlWriterModelSelection: checked ? primarySelection : null,
              })
            }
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

export function SourceControlSettingsPanel({ surface }: { readonly surface?: SettingsSurface }) {
  const inheritedSurface = useSettingsSurface();
  const effectiveSurface = surface ?? inheritedSurface;
  const computerNote = effectiveSurface === "phone" ? PAIRED_COMPUTER_NOTE : undefined;
  const queryClient = useQueryClient();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const primaryEnvironment = usePrimaryEnvironmentDescriptor();
  const hostAuthSupported = primaryEnvironment?.capabilities.sourceControlHostAuth === true;
  useEffect(
    () =>
      subscribeSourceControlAuthChanges((changedEnvironmentId) => {
        evictPullRequestQueriesForEnvironment(queryClient, changedEnvironmentId);
        evictIssueQueriesForEnvironment(queryClient, changedEnvironmentId);
      }),
    [queryClient],
  );
  useSourceControlSetup({ environmentId: primaryEnvironmentId });
  const discovery = useSourceControlDiscovery({ environmentId: primaryEnvironmentId });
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
    void refreshSourceControlDiscovery({ environmentId: primaryEnvironmentId });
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

  return (
    <SettingsSurfaceContext.Provider value={effectiveSurface}>
      <SettingsPageContainer>
        <SettingsPageHeader section="/settings/source-control" />
        <ShownPlace place="sourceControl.panel">
          <SourceControlPanelSection />
        </ShownPlace>
        {isInitialScanPending ? (
          <>
            <SettingsSection
              place="sourceControl.versionControl"
              description={computerNote}
              headerAction={scanButton}
            >
              <DiscoverySkeletonRow />
              <GitDetailsDisclosure gitDetails={undefined} />
              <FetchIntervalRow />
              <FetchPruneRow />
              <RemoteProtocolRow />
            </SettingsSection>
            <CommitsAndBranchesSection description={computerNote} />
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
                    environmentId={primaryEnvironmentId}
                    hostAuthSupported={hostAuthSupported}
                  />
                </Fragment>
              ))}
              <GitDetailsDisclosure gitDetails={gitDiscoveryItem?.gitDetails} />
              <FetchIntervalRow />
              <FetchPruneRow />
              <RemoteProtocolRow />
            </SettingsSection>

            <CommitsAndBranchesSection description={computerNote} />

            {result.sourceControlProviders.length > 0 ? (
              <SettingsSection place="sourceControl.providers" description={computerNote}>
                {visibleProviders.map((item) => (
                  <DiscoveryItemRow
                    key={`provider:${item.kind}`}
                    item={item}
                    environmentId={primaryEnvironmentId}
                    hostAuthSupported={hostAuthSupported}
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
                            environmentId={primaryEnvironmentId}
                            hostAuthSupported={hostAuthSupported}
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
              <FetchIntervalRow />
              <FetchPruneRow />
              <RemoteProtocolRow />
            </SettingsSection>
            <CommitsAndBranchesSection description={computerNote} />
            <EmptySourceControlDiscovery
              description={computerNote}
              error={discovery.error}
              isPending={discovery.isPending}
              onScan={handleScan}
            />
          </>
        )}
        <ReviewsAndPullRequestsSection description={computerNote} />
        <TextGenerationSection description={computerNote} />
      </SettingsPageContainer>
    </SettingsSurfaceContext.Provider>
  );
}
