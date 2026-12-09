/**
 * Settings → Source Control → Issue trackers: connect Jira Cloud sites so their
 * issues show up on the Issues page beside GitHub, GitLab, and Azure DevOps.
 */
import type { EnvironmentId, JiraAuthSiteStatus } from "@threadlines/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import {
  jiraAuthStatusQueryOptions,
  jiraClearCredentialsMutationOptions,
} from "../../lib/issuesReactQuery";
import { cn } from "../../lib/utils";
import { JiraIcon } from "../Icons";
import { Button } from "../ui/button";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { JiraCredentialsDialog } from "./SourceControlHostAuthDialogs";
import { SETTINGS_GROUP_ROW_CLASS, SettingsSection } from "./settingsLayout";

type DialogState =
  | { readonly mode: "closed" }
  | { readonly mode: "add" }
  | { readonly mode: "update"; readonly site: JiraAuthSiteStatus };

function siteDotClass(site: JiraAuthSiteStatus): string {
  return site.status === "authenticated" ? "bg-success" : "bg-warning";
}

export function IssueTrackersSection({
  environmentId,
  description,
}: {
  readonly environmentId: EnvironmentId;
  readonly description?: string | undefined;
}) {
  const queryClient = useQueryClient();
  const statusQuery = useQuery(jiraAuthStatusQueryOptions({ environmentId }));
  const clearMutation = useMutation(
    jiraClearCredentialsMutationOptions({ environmentId, queryClient }),
  );
  const [dialog, setDialog] = useState<DialogState>({ mode: "closed" });
  const [removingHost, setRemovingHost] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const sites = statusQuery.data?.sites ?? [];
  const connected = sites.some((site) => site.status === "authenticated");
  const summary = statusQuery.isPending
    ? "Checking…"
    : statusQuery.isError
      ? "Couldn't check Jira sites on this computer."
      : sites.length === 0
        ? "Not connected. Connect a site to see its issues on the Issues page."
        : connected
          ? `Issues from ${sites.length === 1 ? "this site" : "these sites"} show on the Issues page.`
          : "Sign-in needs attention.";

  const handleRemove = (site: JiraAuthSiteStatus) => {
    setRemovingHost(site.host);
    setActionError(null);
    clearMutation.mutate(
      { host: site.host },
      {
        onError: (cause) =>
          setActionError(cause instanceof Error ? cause.message : `Could not remove ${site.host}.`),
        onSettled: () => setRemovingHost(null),
      },
    );
  };

  return (
    <SettingsSection place="sourceControl.issueTrackers" description={description}>
      <div className={SETTINGS_GROUP_ROW_CLASS} data-testid="jira-settings-row">
        <div className="px-3.5 py-2.5">
          <div className="flex items-start justify-between gap-3 sm:items-center">
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="relative inline-flex size-5 shrink-0 items-center justify-center">
                  <JiraIcon className="size-4" aria-hidden />
                  {sites.length > 0 ? (
                    <span
                      className={cn(
                        "pointer-events-none absolute -left-0.5 -top-0.5 size-2 rounded-full ring-2 ring-background",
                        connected ? "bg-success" : "bg-warning",
                      )}
                      aria-hidden
                    />
                  ) : null}
                </span>
                <span className="truncate text-[13.5px] font-medium text-foreground">
                  Jira Cloud
                </span>
              </div>
              <p className="text-[12.5px] text-muted-foreground">{summary}</p>
            </div>
            <Button
              type="button"
              size="xs"
              variant="outline"
              className="shrink-0"
              disabled={statusQuery.isPending}
              onClick={() => {
                setActionError(null);
                setDialog({ mode: "add" });
              }}
            >
              {sites.length > 0 ? "Add site" : "Connect"}
            </Button>
          </div>

          {sites.length > 0 ? (
            <ul className="mt-2 space-y-1.5 pl-7" aria-label="Connected Jira sites">
              {sites.map((site) => {
                const account = site.email ?? site.account;
                const isRemoving = removingHost === site.host;
                return (
                  <li
                    key={site.host}
                    className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs"
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span
                        className={cn("size-1.5 shrink-0 rounded-full", siteDotClass(site))}
                        aria-hidden
                      />
                      <span className="truncate font-mono text-[12px] text-foreground">
                        {site.host}
                      </span>
                      {account ? (
                        <RedactedSensitiveText
                          value={account}
                          ariaLabel="Toggle Jira account visibility"
                          revealTooltip="Click to reveal account"
                          hideTooltip="Click to hide account"
                        />
                      ) : null}
                      {site.source === "env" ? (
                        <span className="text-muted-foreground">Environment</span>
                      ) : null}
                      {site.status !== "authenticated" && site.detail ? (
                        <span className="text-warning-foreground">{site.detail}</span>
                      ) : null}
                    </div>
                    {site.source === "saved" ? (
                      <div className="flex shrink-0 items-center gap-0.5">
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                          disabled={removingHost !== null}
                          aria-label={`Update credentials for ${site.host}`}
                          onClick={() => {
                            setActionError(null);
                            setDialog({ mode: "update", site });
                          }}
                        >
                          Update
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant="ghost"
                          className="h-6 px-2 text-xs text-muted-foreground hover:text-foreground"
                          disabled={removingHost !== null}
                          aria-label={`Remove ${site.host}`}
                          onClick={() => handleRemove(site)}
                        >
                          {isRemoving ? "Removing…" : "Remove"}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          ) : null}
          {actionError ? (
            <p role="alert" className="mt-1.5 pl-7 text-xs text-destructive-foreground">
              {actionError}
            </p>
          ) : null}
        </div>
      </div>
      <JiraCredentialsDialog
        open={dialog.mode !== "closed"}
        onOpenChange={(open) => {
          if (!open) setDialog({ mode: "closed" });
        }}
        environmentId={environmentId}
        initialSite={dialog.mode === "update" ? dialog.site.host : ""}
        initialEmail={dialog.mode === "update" ? (dialog.site.email ?? "") : ""}
        isUpdating={dialog.mode === "update"}
      />
    </SettingsSection>
  );
}
