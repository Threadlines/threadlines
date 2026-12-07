/**
 * Creates a new issue or Azure DevOps work item in any discovered writable
 * repository or project across GitHub, GitLab, and Azure DevOps.
 */
import type {
  EnvironmentId,
  IssueCreateResult,
  SourceControlProviderKind,
} from "@threadlines/contracts";
import { ISSUE_BODY_MAX_LENGTH, ISSUE_TITLE_MAX_LENGTH } from "@threadlines/contracts";
import { defaultSourceControlHost } from "@threadlines/shared/sourceControl";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CheckIcon, PlusIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import {
  issueCandidatesQueryOptions,
  issueCreateMutationOptions,
} from "../../lib/issuesReactQuery";
import { cn } from "../../lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import {
  PullRequestActorAvatar,
  PullRequestLabelPill,
} from "../pull-requests/pullRequestPresentation";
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
import { Textarea } from "../ui/textarea";
import { failureNotice, toastManager } from "../ui/toast";
import { ISSUE_PROVIDER_LABELS, type ScopedIssueContainer } from "./issues.logic";

const AZURE_WORK_ITEM_TYPES = ["Issue", "Bug", "Task", "User Story"] as const;

function containerOptionKey(container: ScopedIssueContainer): string {
  return `${container.environmentId}:${container.provider}:${container.host}:${container.account ?? ""}:${container.container}`;
}

function formatContainerOptionLabel(
  container: ScopedIssueContainer,
  showEnvironment: boolean,
): string {
  const defaultHost = defaultSourceControlHost(container.provider);
  const hostPrefix =
    defaultHost && container.host.toLowerCase() !== defaultHost.toLowerCase()
      ? `${container.host}/`
      : "";
  const accountSuffix = container.account ? ` (${container.account})` : "";
  const envSuffix = showEnvironment ? ` · ${container.environmentLabel}` : "";
  return `${hostPrefix}${container.label}${accountSuffix}${envSuffix}`;
}

function parseCommaList(value: string): string[] {
  return value
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function CreateIssueDialog({
  open,
  containers,
  defaultContainerKey,
  defaultEnvironmentId,
  onOpenChange,
  onCreated,
}: {
  readonly open: boolean;
  readonly containers: readonly ScopedIssueContainer[];
  readonly defaultContainerKey?: string | null;
  readonly defaultEnvironmentId?: EnvironmentId | null;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (environmentId: EnvironmentId, created: IssueCreateResult) => void;
}) {
  const queryClient = useQueryClient();
  const writableContainers = useMemo(
    () => containers.filter((container) => container.viewerWriteAccess !== "denied"),
    [containers],
  );
  const showEnvironment = useMemo(() => {
    const ids = new Set(writableContainers.map((item) => item.environmentId));
    return ids.size > 1;
  }, [writableContainers]);

  const initialKey = useMemo(() => {
    if (defaultContainerKey) {
      const exact = writableContainers.find((c) => containerOptionKey(c) === defaultContainerKey);
      if (exact) return containerOptionKey(exact);
    }
    if (defaultEnvironmentId) {
      const firstInEnv = writableContainers.find((c) => c.environmentId === defaultEnvironmentId);
      if (firstInEnv) return containerOptionKey(firstInEnv);
    }
    return writableContainers[0] ? containerOptionKey(writableContainers[0]) : "";
  }, [defaultContainerKey, defaultEnvironmentId, writableContainers]);

  const [selectedKey, setSelectedKey] = useState(initialKey);
  const [containerSearch, setContainerSearch] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [previewBody, setPreviewBody] = useState(false);
  const [selectedLabels, setSelectedLabels] = useState<string[]>([]);
  const [customLabelsText, setCustomLabelsText] = useState("");
  const [selectedAssignees, setSelectedAssignees] = useState<string[]>([]);
  const [customAssigneesText, setCustomAssigneesText] = useState("");
  const [workItemType, setWorkItemType] = useState<string>("Issue");

  useEffect(() => {
    if (!open) return;
    setSelectedKey(initialKey);
    setContainerSearch("");
    setTitle("");
    setBody("");
    setPreviewBody(false);
    setSelectedLabels([]);
    setCustomLabelsText("");
    setSelectedAssignees([]);
    setCustomAssigneesText("");
    setWorkItemType("Issue");
  }, [initialKey, open]);

  const selectedContainer = useMemo(
    () =>
      writableContainers.find((container) => containerOptionKey(container) === selectedKey) ??
      writableContainers[0] ??
      null,
    [selectedKey, writableContainers],
  );

  const filteredContainers = useMemo(() => {
    const needle = containerSearch.trim().toLowerCase();
    if (!needle) return writableContainers;
    return writableContainers.filter(
      (container) =>
        container.container.toLowerCase().includes(needle) ||
        container.label.toLowerCase().includes(needle) ||
        container.host.toLowerCase().includes(needle) ||
        ISSUE_PROVIDER_LABELS[container.provider].toLowerCase().includes(needle),
    );
  }, [containerSearch, writableContainers]);

  const supportsCandidates =
    selectedContainer !== null &&
    (selectedContainer.provider === "github" || selectedContainer.provider === "gitlab");

  const candidatesQuery = useQuery({
    ...issueCandidatesQueryOptions({
      environmentId: (selectedContainer?.environmentId ??
        defaultEnvironmentId ??
        "local") as EnvironmentId,
      containerInput: {
        provider: selectedContainer?.provider ?? "github",
        host: selectedContainer?.host ?? "github.com",
        container: selectedContainer?.container ?? "none",
        ...(selectedContainer?.account ? { account: selectedContainer.account } : {}),
      },
    }),
    enabled: open && supportsCandidates && selectedContainer !== null,
  });

  const createMutation = useMutation(
    issueCreateMutationOptions({
      environmentId: (selectedContainer?.environmentId ??
        defaultEnvironmentId ??
        "local") as EnvironmentId,
      queryClient,
    }),
  );

  const toggleLabel = (name: string) => {
    setSelectedLabels((current) =>
      current.some((item) => item.toLowerCase() === name.toLowerCase())
        ? current.filter((item) => item.toLowerCase() !== name.toLowerCase())
        : [...current, name],
    );
  };

  const toggleAssignee = (login: string) => {
    setSelectedAssignees((current) =>
      current.some((item) => item.toLowerCase() === login.toLowerCase())
        ? current.filter((item) => item.toLowerCase() !== login.toLowerCase())
        : [...current, login],
    );
  };

  const canSubmit =
    selectedContainer !== null && title.trim().length > 0 && !createMutation.isPending;

  const handleSubmit = () => {
    if (!selectedContainer || title.trim().length === 0) return;
    const provider: SourceControlProviderKind = selectedContainer.provider;
    const labels = [...new Set([...selectedLabels, ...parseCommaList(customLabelsText)])];
    const assignees =
      provider === "azure-devops"
        ? customAssigneesText.trim().length > 0
          ? [customAssigneesText.trim()]
          : []
        : [...new Set([...selectedAssignees, ...parseCommaList(customAssigneesText)])];

    createMutation.mutate(
      {
        provider,
        host: selectedContainer.host,
        container: selectedContainer.container,
        ...(selectedContainer.account ? { account: selectedContainer.account } : {}),
        title: title.trim(),
        ...(body.trim().length > 0 ? { body } : {}),
        ...(labels.length > 0 ? { labels } : {}),
        ...(assignees.length > 0 ? { assignees } : {}),
        ...(provider === "azure-devops" && workItemType.trim().length > 0
          ? { workItemType: workItemType.trim() }
          : {}),
      },
      {
        onSuccess: (created) => {
          onOpenChange(false);
          onCreated(selectedContainer.environmentId, created);
        },
        onError: (error) => {
          toastManager.add(
            failureNotice({
              title: "Couldn't create the issue",
              error,
            }),
          );
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-xl" data-testid="create-issue-dialog">
        <DialogHeader>
          <DialogTitle>New issue</DialogTitle>
          <DialogDescription>
            Create an issue on any repository or project you have write access to.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-4">
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="create-issue-container-search"
                className="text-xs font-medium text-foreground/85"
              >
                Repository or project
              </label>
              {writableContainers.length > 6 ? (
                <Input
                  id="create-issue-container-search"
                  size="sm"
                  value={containerSearch}
                  placeholder="Filter repositories..."
                  onChange={(event) => setContainerSearch(event.target.value)}
                />
              ) : null}
              <div
                role="listbox"
                aria-label="Repository or project"
                className="flex max-h-36 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border bg-muted/25 p-1"
              >
                {filteredContainers.length === 0 ? (
                  <p className="px-2 py-2 text-xs text-muted-foreground">
                    No matching writable repositories.
                  </p>
                ) : (
                  filteredContainers.map((container) => {
                    const key = containerOptionKey(container);
                    const isSelected = selectedContainer
                      ? containerOptionKey(selectedContainer) === key
                      : false;
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        aria-selected={isSelected}
                        data-testid={`create-issue-container-${container.container}`}
                        className={cn(
                          "flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs transition-colors focus-ring",
                          isSelected
                            ? "bg-accent text-foreground"
                            : "text-foreground/80 hover:bg-muted",
                        )}
                        onClick={() => {
                          setSelectedKey(key);
                          setSelectedLabels([]);
                          setSelectedAssignees([]);
                        }}
                      >
                        <span className="min-w-0 truncate">
                          {formatContainerOptionLabel(container, showEnvironment)}
                        </span>
                        <span className="flex shrink-0 items-center gap-1.5">
                          <span className="font-mono text-[10px] text-muted-foreground">
                            {ISSUE_PROVIDER_LABELS[container.provider]}
                          </span>
                          {container.inWorkspace ? (
                            <span className="font-mono text-[10px] text-muted-foreground">
                              local
                            </span>
                          ) : null}
                          {isSelected ? <CheckIcon aria-hidden className="size-3.5" /> : null}
                        </span>
                      </button>
                    );
                  })
                )}
              </div>
            </div>

            {selectedContainer?.provider === "azure-devops" ? (
              <div className="flex flex-col gap-1.5">
                <label
                  htmlFor="create-issue-work-item-type"
                  className="text-xs font-medium text-foreground/85"
                >
                  Work item type
                </label>
                <div className="flex flex-wrap items-center gap-1.5">
                  {AZURE_WORK_ITEM_TYPES.map((typeName) => (
                    <Button
                      key={typeName}
                      type="button"
                      size="xs"
                      variant={workItemType === typeName ? "secondary" : "ghost"}
                      onClick={() => setWorkItemType(typeName)}
                    >
                      {typeName}
                    </Button>
                  ))}
                  <Input
                    id="create-issue-work-item-type"
                    size="sm"
                    className="w-32"
                    value={workItemType}
                    placeholder="Custom type"
                    onChange={(event) => setWorkItemType(event.target.value)}
                  />
                </div>
              </div>
            ) : null}

            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="create-issue-title"
                className="text-xs font-medium text-foreground/85"
              >
                Title
              </label>
              <Input
                id="create-issue-title"
                autoFocus
                size="sm"
                maxLength={ISSUE_TITLE_MAX_LENGTH}
                value={title}
                placeholder="Short summary of the issue"
                data-testid="create-issue-title-input"
                onChange={(event) => setTitle(event.target.value)}
                onKeyDown={(event) => {
                  if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canSubmit) {
                    event.preventDefault();
                    handleSubmit();
                  }
                }}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <div className="flex items-center justify-between">
                <label
                  htmlFor="create-issue-body"
                  className="text-xs font-medium text-foreground/85"
                >
                  Description
                </label>
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  className="text-muted-foreground"
                  aria-pressed={previewBody}
                  onClick={() => setPreviewBody((current) => !current)}
                >
                  {previewBody ? "Write" : "Preview"}
                </Button>
              </div>
              {previewBody ? (
                <div className="min-h-28 rounded-lg border border-border px-3 py-2">
                  {body.trim().length === 0 ? (
                    <p className="text-xs text-muted-foreground">Nothing to preview.</p>
                  ) : (
                    <ChatMarkdown
                      text={body}
                      cwd=""
                      environmentId={selectedContainer?.environmentId}
                      html="github"
                    />
                  )}
                </div>
              ) : (
                <Textarea
                  id="create-issue-body"
                  size="sm"
                  rows={5}
                  maxLength={ISSUE_BODY_MAX_LENGTH}
                  value={body}
                  placeholder="Steps to reproduce, context, or acceptance criteria"
                  data-testid="create-issue-body-input"
                  onChange={(event) => setBody(event.target.value)}
                  onKeyDown={(event) => {
                    if ((event.metaKey || event.ctrlKey) && event.key === "Enter" && canSubmit) {
                      event.preventDefault();
                      handleSubmit();
                    }
                  }}
                />
              )}
            </div>

            {supportsCandidates ? (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-foreground/85">Labels</span>
                  {candidatesQuery.data && candidatesQuery.data.labels.length > 0 ? (
                    <div className="flex max-h-24 flex-wrap gap-1 overflow-y-auto rounded-lg border border-border/70 p-1.5">
                      {candidatesQuery.data.labels.slice(0, 24).map((label) => {
                        const active = selectedLabels.some(
                          (item) => item.toLowerCase() === label.name.toLowerCase(),
                        );
                        return (
                          <button
                            key={label.name}
                            type="button"
                            aria-pressed={active}
                            className={cn(
                              "cursor-pointer rounded-full transition-opacity focus-ring",
                              active ? "ring-1 ring-foreground/40" : "opacity-70 hover:opacity-100",
                            )}
                            onClick={() => toggleLabel(label.name)}
                          >
                            <PullRequestLabelPill name={label.name} color={label.color} />
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <Input
                      size="sm"
                      value={customLabelsText}
                      placeholder="Comma-separated labels"
                      onChange={(event) => setCustomLabelsText(event.target.value)}
                    />
                  )}
                </div>

                <div className="flex flex-col gap-1.5">
                  <span className="text-xs font-medium text-foreground/85">Assignees</span>
                  {candidatesQuery.data && candidatesQuery.data.assignees.length > 0 ? (
                    <div className="flex max-h-24 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border/70 p-1">
                      {candidatesQuery.data.assignees.slice(0, 16).map((person) => {
                        const active = selectedAssignees.some(
                          (item) => item.toLowerCase() === person.login.toLowerCase(),
                        );
                        return (
                          <button
                            key={person.login}
                            type="button"
                            aria-pressed={active}
                            className={cn(
                              "flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors focus-ring",
                              active
                                ? "bg-accent text-foreground"
                                : "text-muted-foreground hover:bg-muted hover:text-foreground",
                            )}
                            onClick={() => toggleAssignee(person.login)}
                          >
                            <span className="flex min-w-0 items-center gap-1.5">
                              <PullRequestActorAvatar actor={person} />
                              <span className="truncate">{person.login}</span>
                            </span>
                            {active ? (
                              <XIcon aria-hidden className="size-3 shrink-0" />
                            ) : (
                              <PlusIcon aria-hidden className="size-3 shrink-0 opacity-50" />
                            )}
                          </button>
                        );
                      })}
                    </div>
                  ) : (
                    <Input
                      size="sm"
                      value={customAssigneesText}
                      placeholder="Comma-separated logins"
                      onChange={(event) => setCustomAssigneesText(event.target.value)}
                    />
                  )}
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="create-issue-tags"
                    className="text-xs font-medium text-foreground/85"
                  >
                    Tags
                  </label>
                  <Input
                    id="create-issue-tags"
                    size="sm"
                    value={customLabelsText}
                    placeholder="Comma-separated tags"
                    onChange={(event) => setCustomLabelsText(event.target.value)}
                  />
                </div>
                <div className="flex flex-col gap-1.5">
                  <label
                    htmlFor="create-issue-assignee"
                    className="text-xs font-medium text-foreground/85"
                  >
                    Assignee
                  </label>
                  <Input
                    id="create-issue-assignee"
                    size="sm"
                    value={customAssigneesText}
                    placeholder="Single assignee name or email"
                    onChange={(event) => setCustomAssigneesText(event.target.value)}
                  />
                </div>
              </div>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="ghost" size="sm" />}>Cancel</DialogClose>
          <Button
            size="sm"
            disabled={!canSubmit}
            data-testid="create-issue-submit"
            onClick={handleSubmit}
          >
            {createMutation.isPending ? "Creating..." : "Create issue"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
