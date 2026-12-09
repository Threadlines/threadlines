import type {
  EnvironmentId,
  ServerSettings,
  SourceControlDiscoveryResult,
} from "@threadlines/contracts";
import {
  SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS,
  SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS,
} from "@threadlines/shared/appPlaces";
import { formatWorktreeAutoCleanupSummaryPhrase } from "@threadlines/shared/worktreeAutoCleanup";
import { countSourceControlProjectOverrides } from "@threadlines/shared/serverSettings";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";

import { usePrimaryEnvironmentId } from "../../environments/primary";
import { useComputerServerSettings } from "../../hooks/useComputerServerSettings";
import { useSourceControlDiscovery } from "../../lib/sourceControlDiscoveryState";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
import { Button } from "../ui/button";

function formatGitVersion(version: string): string {
  const cleaned = version.trim().replace(/^git\s+version\s+/i, "");
  return cleaned.length > 0 ? `Git ${cleaned}` : "Git installed";
}

export function formatFleetSourceControlTitle(input: {
  readonly discovery: SourceControlDiscoveryResult | null;
  readonly isPending: boolean;
  readonly error: string | null;
}): string {
  if (input.discovery === null) {
    if (input.isPending) {
      return "Checking Git and hosting tools...";
    }
    return input.error ? "Could not check Git tools" : "Source Control";
  }

  const parts: string[] = [];
  const git = input.discovery.versionControlSystems.find(
    (item) => item.implemented && item.kind === "git",
  );
  if (git) {
    if (git.status === "available") {
      const version = Option.getOrNull(git.version);
      parts.push(version ? formatGitVersion(version) : "Git installed");
    } else {
      parts.push("Git not found");
    }
  }

  const signedInProviders: string[] = [];
  let hasUnknownAuth = false;
  for (const provider of input.discovery.sourceControlProviders) {
    const accounts = provider.auth.accounts ?? [];
    const authenticatedAccounts = accounts.filter((account) => account.status === "authenticated");
    if (authenticatedAccounts.length > 1) {
      signedInProviders.push(`${provider.label} (${authenticatedAccounts.length} accounts)`);
    } else if (authenticatedAccounts.length === 1 || provider.auth.status === "authenticated") {
      signedInProviders.push(provider.label);
    } else if (
      provider.auth.status === "unknown" ||
      accounts.some((account) => account.status === "unknown")
    ) {
      hasUnknownAuth = true;
    }
  }

  if (signedInProviders.length > 0) {
    parts.push(signedInProviders.join(", "));
  } else if (hasUnknownAuth) {
    parts.push("Hosting auth status unknown");
  } else if (input.discovery.sourceControlProviders.length > 0) {
    parts.push("No hosting accounts signed in");
  }

  return parts.length > 0 ? parts.join(" · ") : "Source Control";
}

export function formatFleetSourceControlDefaults(settings: ServerSettings): string {
  const parts: string[] = [
    SOURCE_CONTROL_DEFAULT_COMMIT_ACTION_LABELS[settings.sourceControlDefaultCommitAction],
    `Default branch: ${SOURCE_CONTROL_DEFAULT_BRANCH_PUSH_POLICY_LABELS[settings.sourceControlDefaultBranchPushPolicy]}`,
  ];
  const prefix = settings.sourceControlBranchPrefix.trim();
  if (prefix.length > 0) {
    parts.push(`Prefix "${prefix}"`);
  }
  if (settings.autoCleanupUnusedWorktreesDays > 0) {
    parts.push(
      `Clean up worktrees after ${formatWorktreeAutoCleanupSummaryPhrase(settings.autoCleanupUnusedWorktreesDays)}`,
    );
  }
  const overriddenProjects = Object.values(settings.sourceControlProjectOverrides ?? {}).filter(
    (override) => countSourceControlProjectOverrides(override) > 0,
  ).length;
  if (overriddenProjects === 1) {
    parts.push("1 project with overrides");
  } else if (overriddenProjects > 1) {
    parts.push(`${overriddenProjects} projects with overrides`);
  }
  return parts.join(" · ");
}

function FleetSourceControlConnectedRow({
  discoveryEnvironmentId,
  targetEnvironmentId,
  settings,
}: {
  readonly discoveryEnvironmentId: EnvironmentId | null;
  readonly targetEnvironmentId: EnvironmentId;
  readonly settings: ServerSettings;
}) {
  const navigate = useNavigate();
  const discovery = useSourceControlDiscovery({ environmentId: discoveryEnvironmentId });
  const title = formatFleetSourceControlTitle({
    discovery: discovery.data,
    isPending: discovery.isPending,
    error: discovery.error,
  });
  const description = formatFleetSourceControlDefaults(settings);

  return (
    <SettingsRow
      title={title}
      description={description}
      control={
        <Button
          size="xs"
          variant="outline"
          onClick={() =>
            void navigate({
              to: "/settings/source-control",
              search: { environment: targetEnvironmentId },
            })
          }
        >
          Open Source Control settings
        </Button>
      }
    />
  );
}

/**
 * Source Control status and defaults summary on a computer's Fleet page.
 * Subscribes to discovery only while the computer is connected and its config
 * is ready, so offline computers are never probed.
 */
export function FleetSourceControlGroup({
  environmentId,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const server = useComputerServerSettings(environmentId);

  return (
    <SettingsSection place="fleet.sourceControl" data-testid="fleet-source-control-group">
      {server.isConfigReady ? (
        <FleetSourceControlConnectedRow
          discoveryEnvironmentId={server.isPrimaryBackend ? primaryEnvironmentId : environmentId}
          targetEnvironmentId={environmentId}
          settings={server.settings}
        />
      ) : (
        <SettingsRow
          title={
            server.connectionState === "connecting"
              ? "Connecting..."
              : server.isConfigStale && server.isConnected
                ? "Syncing settings..."
                : "Not connected"
          }
          description={
            server.connectionState === "connecting" || (server.isConfigStale && server.isConnected)
              ? `Waiting for ${label} to send its latest Source Control settings.`
              : `Connect ${label} to view its Git tools, hosting accounts, and Source Control defaults.`
          }
        />
      )}
    </SettingsSection>
  );
}
