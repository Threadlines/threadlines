/**
 * Starts a coding thread for an issue when its repository is not cloned locally
 * yet, when an Azure DevOps project has multiple Git repositories to choose
 * from, or when the user wants to pick a different workspace project.
 *
 * Host-safe cloning: always passes the server-verified clone URL and explicit
 * `host` to `sourceControl.cloneRepository` so self-hosted repositories never
 * clone from a default instance.
 */
import { inferDefaultProjectsBaseDirectory, scopeProjectRef } from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  IssueDetail,
  IssueListEntry,
  IssueRepositoryTarget,
  ProjectId,
} from "@threadlines/contracts";
import { deriveRepositoryDirectoryName } from "@threadlines/shared/git";
import {
  defaultSourceControlHost,
  resolveRemoteCloneProtocol,
} from "@threadlines/shared/sourceControl";
import { useQueryClient } from "@tanstack/react-query";
import { CheckIcon, CopyIcon, FolderGit2Icon, GitBranchPlusIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { readEnvironmentApi } from "../../environmentApi";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useNewThreadHandler } from "../../hooks/useHandleNewThread";
import { useSettings } from "../../hooks/useSettings";
import { gitCloneRepositoryMutationOptions, runGitMutation } from "../../lib/gitReactQuery";
import { inferProjectTitleFromPath, joinProjectPath } from "../../lib/projectPaths";
import { getSourceControlDiscoverySnapshot } from "../../lib/sourceControlDiscoveryState";
import { cn, newCommandId, newProjectId } from "../../lib/utils";
import { waitForProjectInStore } from "../../lib/waitForProject";
import { sortByName } from "../../lib/nameSort";
import { selectWorkspaceProjectsAcrossEnvironments, useStore } from "../../store";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { failureNotice, toastManager } from "../ui/toast";
import { formatIssueDisplayKey, issueThreadStart } from "./issues.logic";

export type IssueThreadStartSource = Pick<
  IssueListEntry,
  | "provider"
  | "host"
  | "container"
  | "number"
  | "displayKey"
  | "title"
  | "url"
  | "labels"
  | "repositories"
> & {
  readonly body?: string;
  readonly comments?: IssueDetail["comments"];
};

function chooseCloneUrl(input: {
  readonly target: IssueRepositoryTarget;
  readonly preferredProtocol: "https" | "ssh";
}): string | null {
  if (input.preferredProtocol === "ssh") {
    return input.target.sshUrl ?? input.target.httpsUrl;
  }
  return input.target.httpsUrl ?? input.target.sshUrl;
}

export function CloneIssueRepoDialog({
  open,
  environmentId,
  issue,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly environmentId: EnvironmentId;
  readonly issue: IssueThreadStartSource | null;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const { handleNewThread } = useNewThreadHandler();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const settings = useSettings();
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const allProjects = useStore(useShallow(selectWorkspaceProjectsAcrossEnvironments));
  const envProjects = useMemo(
    () => allProjects.filter((project) => project.environmentId === environmentId),
    [allProjects, environmentId],
  );
  const { copyToClipboard, isCopied } = useCopyToClipboard();

  const repositories = issue?.repositories ?? [];
  const [selectedRepoIndex, setSelectedRepoIndex] = useState(0);
  const [selectedExistingProjectId, setSelectedExistingProjectId] = useState<ProjectId | "">("");
  const [destinationPath, setDestinationPath] = useState("");
  const [isWorking, setIsWorking] = useState(false);
  const [isCloning, setIsCloning] = useState(false);
  const cloneAbortRef = useRef<AbortController | null>(null);

  const selectedRepo: IssueRepositoryTarget | null =
    repositories[selectedRepoIndex] ?? repositories[0] ?? null;

  const preferredProtocol = useMemo(() => {
    if (!issue) return "https" as const;
    const configuredProtocol =
      primaryEnvironmentId !== null && environmentId === primaryEnvironmentId
        ? settings.sourceControlRemoteProtocol
        : (savedEnvironmentRuntimeById[environmentId]?.serverConfig?.settings
            .sourceControlRemoteProtocol ?? "auto");
    const discovered = getSourceControlDiscoverySnapshot({
      environmentId,
    }).data?.sourceControlProviders.find((item) => item.kind === issue.provider);
    return resolveRemoteCloneProtocol({
      configuredProtocol,
      providerPreferredProtocol: discovered?.auth.preferredProtocol ?? null,
      fallbackProtocol: "https",
    });
  }, [
    environmentId,
    issue,
    primaryEnvironmentId,
    savedEnvironmentRuntimeById,
    settings.sourceControlRemoteProtocol,
  ]);

  const cloneUrl = selectedRepo
    ? chooseCloneUrl({ target: selectedRepo, preferredProtocol })
    : null;

  useEffect(() => {
    if (!open || !issue) return;
    setSelectedRepoIndex(0);
    setSelectedExistingProjectId("");
    setIsWorking(false);
  }, [issue, open]);

  useEffect(() => {
    if (!open || !selectedRepo || selectedRepo.projectId) return;
    const baseDir =
      inferDefaultProjectsBaseDirectory({
        baseDirectory: null,
        projectRoots: envProjects.map((project) => project.cwd),
      }) ?? "~/projects";
    const repoDirName =
      (cloneUrl ? deriveRepositoryDirectoryName(cloneUrl) : null) ??
      selectedRepo.repository.split("/").filter(Boolean).at(-1) ??
      "repository";
    setDestinationPath(joinProjectPath(baseDir, repoDirName));
  }, [cloneUrl, envProjects, open, selectedRepo]);

  if (!issue) return null;

  const issueKey = formatIssueDisplayKey(issue);
  const threadStart = issueThreadStart({
    provider: issue.provider,
    container: issue.container,
    number: issue.number,
    ...(issue.displayKey ? { displayKey: issue.displayKey } : {}),
    title: issue.title,
    url: issue.url,
    body: issue.body ?? "",
    labels: issue.labels,
    comments: issue.comments ?? [],
  });

  const handleStartInWorkspaceProject = async (projectId: ProjectId) => {
    setIsWorking(true);
    try {
      await handleNewThread(scopeProjectRef(environmentId, projectId), threadStart);
      onOpenChange(false);
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't start the thread",
          error,
        }),
      );
    } finally {
      setIsWorking(false);
    }
  };

  const handleCloneAndStart = async () => {
    if (!selectedRepo || !cloneUrl || destinationPath.trim().length === 0) return;
    // Jira issues have no Git remote; the dialog never offers a clone for them.
    const cloneProvider = issue.provider;
    if (cloneProvider === "jira") return;
    const api = readEnvironmentApi(environmentId);
    if (!api) {
      toastManager.add(
        failureNotice({
          title: "Couldn't clone the repository",
          reason: "This computer is not connected.",
        }),
      );
      return;
    }

    const abort = new AbortController();
    cloneAbortRef.current = abort;
    setIsWorking(true);
    setIsCloning(true);
    try {
      const cloned = await runGitMutation(
        queryClient,
        gitCloneRepositoryMutationOptions({ environmentId }),
        {
          remoteUrl: cloneUrl,
          destinationPath: destinationPath.trim(),
          provider: cloneProvider,
          host: issue.host,
          signal: abort.signal,
        },
      );
      setIsCloning(false);
      const projectId = newProjectId();
      const title = inferProjectTitleFromPath(cloned.cwd);
      await api.orchestration.dispatchCommand({
        type: "project.create",
        commandId: newCommandId(),
        projectId,
        title,
        workspaceRoot: cloned.cwd,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: null,
        createdAt: new Date().toISOString(),
      });
      const createdProjectRef = scopeProjectRef(environmentId, projectId);
      await waitForProjectInStore(createdProjectRef);
      await handleNewThread(createdProjectRef, threadStart);
      onOpenChange(false);
    } catch (error) {
      if (abort.signal.aborted) return;
      toastManager.add(
        failureNotice({
          title: "Couldn't clone and start thread",
          error,
        }),
      );
    } finally {
      setIsCloning(false);
      setIsWorking(false);
    }
  };

  const canCloneSelectedRepo =
    selectedRepo !== null &&
    !selectedRepo.projectId &&
    cloneUrl !== null &&
    destinationPath.trim().length > 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // A clone ends with Cancel clone. Closed and opened for another issue,
        // the dialog would mix the two up.
        if (next || !isCloning) onOpenChange(next);
      }}
    >
      <DialogPopup className="max-w-lg" data-testid="clone-issue-repo-dialog">
        <DialogHeader>
          <DialogTitle>Start a thread for {issueKey}</DialogTitle>
          <DialogDescription>
            {selectedRepo?.projectId
              ? "Choose which repository to work in for this issue."
              : repositories.length > 0
                ? "This repository is not in your Threadlines workspace yet. Clone it directly or start in an existing project."
                : issue.provider === "jira"
                  ? "Jira issues aren't tied to a Git repository. Pick a workspace project or copy the issue prompt."
                  : "This work item is not linked to a Git repository. Pick a workspace project or copy the issue prompt."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="rounded-lg bg-muted/50 px-3 py-2 text-xs">
              <div className="font-mono text-[11px] text-muted-foreground">
                {issue.provider === "jira"
                  ? issueKey
                  : (() => {
                      const defaultHost = defaultSourceControlHost(issue.provider);
                      const containerLabel =
                        !defaultHost || issue.host.toLowerCase() !== defaultHost.toLowerCase()
                          ? `${issue.host}/${issue.container}`
                          : issue.container;
                      return `${containerLabel} ${issueKey}`;
                    })()}
              </div>
              <div className="mt-0.5 font-medium text-foreground">{issue.title}</div>
            </div>

            {repositories.length > 1 ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground/85">Repository</span>
                <div className="flex flex-col gap-1">
                  {repositories.map((repo, index) => {
                    const active = index === selectedRepoIndex;
                    return (
                      <button
                        key={repo.repository}
                        type="button"
                        aria-pressed={active}
                        className={cn(
                          "flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-left text-xs transition-colors focus-ring",
                          active
                            ? "border-foreground/30 bg-accent text-foreground"
                            : "border-border text-foreground/80 hover:bg-muted/60",
                        )}
                        onClick={() => setSelectedRepoIndex(index)}
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          <FolderGit2Icon aria-hidden className="size-3.5 shrink-0" />
                          <span className="truncate font-mono">{repo.repository}</span>
                        </span>
                        <span className="shrink-0 text-[11px] text-muted-foreground">
                          {repo.projectId ? "In workspace" : "Not cloned"}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}

            {selectedRepo && !selectedRepo.projectId && cloneUrl ? (
              <div className="flex flex-col gap-2">
                <div className="flex flex-col gap-1">
                  <span className="text-xs font-medium text-foreground/85">Clone URL</span>
                  <div className="truncate rounded-md bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] text-muted-foreground">
                    {cloneUrl}
                  </div>
                </div>
                <div className="flex flex-col gap-1">
                  <label
                    htmlFor="clone-issue-destination"
                    className="text-xs font-medium text-foreground/85"
                  >
                    Destination folder
                  </label>
                  <Input
                    id="clone-issue-destination"
                    size="sm"
                    value={destinationPath}
                    disabled={isWorking}
                    data-testid="clone-issue-destination-input"
                    onChange={(event) => setDestinationPath(event.target.value)}
                  />
                </div>
                {isCloning ? (
                  <p role="status" className="text-xs text-muted-foreground">
                    Cloning. A large repository can take several minutes. If Git opens a sign-in
                    window, finish signing in there.
                  </p>
                ) : null}
              </div>
            ) : null}

            {(!selectedRepo || !selectedRepo.projectId) && envProjects.length > 0 ? (
              <div className="flex flex-col gap-1.5 border-t border-border/60 pt-3">
                <span className="text-xs font-medium text-foreground/85">
                  Or start in an existing workspace project
                </span>
                <div className="flex max-h-32 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border/70 p-1">
                  {sortByName(envProjects).map((project) => {
                    const active = selectedExistingProjectId === project.id;
                    return (
                      <button
                        key={project.id}
                        type="button"
                        aria-pressed={active}
                        className={cn(
                          "flex cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors focus-ring",
                          active
                            ? "bg-accent text-foreground"
                            : "text-foreground/80 hover:bg-muted",
                        )}
                        onClick={() =>
                          setSelectedExistingProjectId((current) =>
                            current === project.id ? "" : project.id,
                          )
                        }
                      >
                        <span className="truncate">{project.name}</span>
                        {active ? <CheckIcon aria-hidden className="size-3.5 shrink-0" /> : null}
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="sm:mr-auto"
            onClick={() => copyToClipboard(threadStart.initialPrompt)}
          >
            <CopyIcon className="size-3.5" />
            {isCopied ? "Prompt copied" : "Copy prompt"}
          </Button>
          {isCloning ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => cloneAbortRef.current?.abort()}
            >
              Cancel clone
            </Button>
          ) : (
            <DialogClose render={<Button variant="ghost" size="sm" disabled={isWorking} />}>
              Cancel
            </DialogClose>
          )}
          {selectedExistingProjectId ? (
            <Button
              size="sm"
              disabled={isWorking}
              data-testid="start-issue-in-existing-project"
              onClick={() => void handleStartInWorkspaceProject(selectedExistingProjectId)}
            >
              <GitBranchPlusIcon className="size-3.5" />
              {isWorking ? "Starting..." : "Start thread"}
            </Button>
          ) : selectedRepo?.projectId ? (
            <Button
              size="sm"
              disabled={isWorking}
              data-testid="start-issue-in-matched-project"
              onClick={() => void handleStartInWorkspaceProject(selectedRepo.projectId!)}
            >
              <GitBranchPlusIcon className="size-3.5" />
              {isWorking
                ? "Starting..."
                : `Start in ${selectedRepo.projectTitle ?? selectedRepo.repository}`}
            </Button>
          ) : repositories.length === 0 ? (
            <Button size="sm" disabled data-testid="start-issue-pick-project">
              <GitBranchPlusIcon className="size-3.5" />
              Start thread
            </Button>
          ) : (
            <Button
              size="sm"
              disabled={!canCloneSelectedRepo || isWorking}
              data-testid="clone-issue-repo-submit"
              onClick={() => void handleCloneAndStart()}
            >
              <FolderGit2Icon className="size-3.5" />
              {isWorking ? "Cloning..." : "Clone and start thread"}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
