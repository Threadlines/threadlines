/**
 * Creates a new issue, Azure DevOps work item, or Jira issue in any discovered
 * writable repository or project across GitHub, GitLab, Azure DevOps, and Jira Cloud.
 */
import type {
  EnvironmentId,
  IssueActor,
  IssueCreateResult,
  IssueProviderKind,
} from "@threadlines/contracts";
import { ISSUE_BODY_MAX_LENGTH, ISSUE_TITLE_MAX_LENGTH } from "@threadlines/contracts";
import { defaultSourceControlHost } from "@threadlines/shared/sourceControl";
import { useDebouncedValue } from "@tanstack/react-pacer";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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
import {
  ISSUE_PROVIDER_LABELS,
  issueAssigneeValue,
  issueCandidatesSearchOnServer,
  issueHasSingleAssignee,
  type ScopedIssueContainer,
} from "./issues.logic";

const AZURE_WORK_ITEM_TYPES = ["Issue", "Bug", "Task", "User Story"] as const;
const JIRA_FALLBACK_ISSUE_TYPES = ["Task", "Bug", "Story"] as const;
const ASSIGNEE_SEARCH_DEBOUNCE_MS = 250;

function containerOptionKey(container: ScopedIssueContainer): string {
  return `${container.environmentId}:${container.provider}:${container.host}:${container.account ?? ""}:${container.container}`;
}

function formatContainerOptionLabel(
  container: ScopedIssueContainer,
  showEnvironment: boolean,
): string {
  const defaultHost = defaultSourceControlHost(container.provider);
  const hostPrefix =
    container.provider !== "jira" &&
    (!defaultHost || container.host.toLowerCase() !== defaultHost.toLowerCase())
      ? `${container.host}/`
      : "";
  const accountSuffix = container.account ? ` (${container.account})` : "";
  const siteSuffix =
    container.provider === "jira" ? ` · ${container.host.replace(/\.atlassian\.net$/iu, "")}` : "";
  const envSuffix = showEnvironment ? ` · ${container.environmentLabel}` : "";
  return `${hostPrefix}${container.label}${accountSuffix}${siteSuffix}${envSuffix}`;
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
  const [selectedAssignees, setSelectedAssignees] = useState<IssueActor[]>([]);
  const [customAssigneesText, setCustomAssigneesText] = useState("");
  const [assigneeSearch, setAssigneeSearch] = useState("");
  const [debouncedAssigneeSearch] = useDebouncedValue(assigneeSearch.trim(), {
    wait: ASSIGNEE_SEARCH_DEBOUNCE_MS,
  });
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
    setAssigneeSearch("");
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

  const selectedProvider = selectedContainer?.provider ?? null;
  const supportsCandidates =
    selectedProvider === "github" ||
    selectedProvider === "gitlab" ||
    selectedProvider === "gitea" ||
    selectedProvider === "jira";
  const searchesAssigneesOnServer =
    selectedProvider !== null && issueCandidatesSearchOnServer(selectedProvider);
  const singleAssignee = selectedProvider !== null && issueHasSingleAssignee(selectedProvider);

  const candidatesEnvironmentId = (selectedContainer?.environmentId ??
    defaultEnvironmentId ??
    "local") as EnvironmentId;
  const candidatesContainerInput = {
    provider: selectedContainer?.provider ?? "github",
    host: selectedContainer?.host ?? "github.com",
    container: selectedContainer?.container ?? "none",
    ...(selectedContainer?.account ? { account: selectedContainer.account } : {}),
  } as const;

  const candidatesQuery = useQuery({
    ...issueCandidatesQueryOptions({
      environmentId: candidatesEnvironmentId,
      containerInput: candidatesContainerInput,
    }),
    enabled: open && supportsCandidates && selectedContainer !== null,
  });

  // Labels and issue types come from the unfiltered query above; a typed search asks
  // the host for matching people so large GitLab projects and Jira sites are reachable.
  const assigneeSearchQuery = useQuery({
    ...issueCandidatesQueryOptions({
      environmentId: candidatesEnvironmentId,
      containerInput: { ...candidatesContainerInput, query: debouncedAssigneeSearch },
    }),
    enabled:
      open &&
      supportsCandidates &&
      searchesAssigneesOnServer &&
      selectedContainer !== null &&
      debouncedAssigneeSearch.length > 0,
    placeholderData: keepPreviousData,
  });

  const assigneeResults: readonly IssueActor[] = useMemo(() => {
    if (searchesAssigneesOnServer && assigneeSearch.trim().length > 0) {
      return assigneeSearchQuery.data?.assignees ?? [];
    }
    const all = candidatesQuery.data?.assignees ?? [];
    const needle = assigneeSearch.trim().toLowerCase();
    return needle.length === 0
      ? all
      : all.filter((person) => person.login.toLowerCase().includes(needle));
  }, [
    assigneeSearch,
    assigneeSearchQuery.data?.assignees,
    candidatesQuery.data?.assignees,
    searchesAssigneesOnServer,
  ]);

  const assigneeChoices: readonly IssueActor[] = useMemo(() => {
    const byValue = new Map<string, IssueActor>();
    for (const person of selectedAssignees) byValue.set(issueAssigneeValue(person), person);
    for (const person of assigneeResults.slice(0, 16)) {
      const value = issueAssigneeValue(person);
      if (!byValue.has(value)) byValue.set(value, person);
    }
    return [...byValue.values()];
  }, [assigneeResults, selectedAssignees]);

  const showAssigneeSearch =
    searchesAssigneesOnServer || (candidatesQuery.data?.assignees.length ?? 0) > 16;
  const assigneeSearchPending =
    assigneeSearch.trim().length > 0 &&
    searchesAssigneesOnServer &&
    (assigneeSearch.trim() !== debouncedAssigneeSearch || assigneeSearchQuery.isFetching);

  const jiraIssueTypes =
    candidatesQuery.data?.workItemTypes && candidatesQuery.data.workItemTypes.length > 0
      ? candidatesQuery.data.workItemTypes
      : JIRA_FALLBACK_ISSUE_TYPES;
  const effectiveJiraIssueType = jiraIssueTypes.includes(workItemType)
    ? workItemType
    : jiraIssueTypes.includes("Task")
      ? "Task"
      : (jiraIssueTypes[0] ?? "Task");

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

  const toggleAssignee = (person: IssueActor) => {
    const value = issueAssigneeValue(person).toLowerCase();
    setSelectedAssignees((current) => {
      if (current.some((item) => issueAssigneeValue(item).toLowerCase() === value)) {
        return current.filter((item) => issueAssigneeValue(item).toLowerCase() !== value);
      }
      return singleAssignee ? [person] : [...current, person];
    });
  };

  const canSubmit =
    selectedContainer !== null && title.trim().length > 0 && !createMutation.isPending;

  const handleSubmit = () => {
    if (!selectedContainer || title.trim().length === 0) return;
    const provider: IssueProviderKind = selectedContainer.provider;
    const labels = [...new Set([...selectedLabels, ...parseCommaList(customLabelsText)])];
    const pickedAssignees = selectedAssignees.map(issueAssigneeValue);
    const assignees =
      provider === "azure-devops"
        ? customAssigneesText.trim().length > 0
          ? [customAssigneesText.trim()]
          : []
        : provider === "jira"
          ? pickedAssignees.length > 0
            ? pickedAssignees.slice(0, 1)
            : customAssigneesText.trim().length > 0
              ? [customAssigneesText.trim()]
              : []
          : [...new Set([...pickedAssignees, ...parseCommaList(customAssigneesText)])];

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
        ...(provider === "jira" ? { workItemType: effectiveJiraIssueType } : {}),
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
                          setAssigneeSearch("");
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

            {selectedContainer?.provider === "jira" ? (
              <div className="flex flex-col gap-1.5">
                <span className="text-xs font-medium text-foreground/85">Issue type</span>
                <div
                  role="radiogroup"
                  aria-label="Issue type"
                  className="flex flex-wrap items-center gap-1.5"
                  data-testid="create-issue-jira-type"
                >
                  {jiraIssueTypes.map((typeName) => (
                    <Button
                      key={typeName}
                      type="button"
                      size="xs"
                      role="radio"
                      aria-checked={effectiveJiraIssueType === typeName}
                      variant={effectiveJiraIssueType === typeName ? "secondary" : "ghost"}
                      onClick={() => setWorkItemType(typeName)}
                    >
                      {typeName}
                    </Button>
                  ))}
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
                  <span className="text-xs font-medium text-foreground/85">
                    {singleAssignee ? "Assignee" : "Assignees"}
                  </span>
                  {showAssigneeSearch ? (
                    <Input
                      size="sm"
                      value={assigneeSearch}
                      placeholder="Search people..."
                      aria-label="Search assignees"
                      data-testid="create-issue-assignee-search"
                      onChange={(event) => setAssigneeSearch(event.target.value)}
                    />
                  ) : null}
                  {assigneeChoices.length > 0 ? (
                    <div className="flex max-h-24 flex-col gap-0.5 overflow-y-auto rounded-lg border border-border/70 p-1">
                      {assigneeChoices.map((person) => {
                        const value = issueAssigneeValue(person).toLowerCase();
                        const active = selectedAssignees.some(
                          (item) => issueAssigneeValue(item).toLowerCase() === value,
                        );
                        return (
                          <button
                            key={issueAssigneeValue(person)}
                            type="button"
                            aria-pressed={active}
                            className={cn(
                              "flex cursor-pointer items-center justify-between gap-2 rounded px-1.5 py-1 text-left text-xs transition-colors focus-ring",
                              active
                                ? "bg-accent text-foreground"
                                : "text-muted-foreground hover:bg-muted hover:text-foreground",
                            )}
                            onClick={() => toggleAssignee(person)}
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
                  ) : assigneeSearch.trim().length > 0 ? (
                    <p className="px-1 py-1 text-xs text-muted-foreground">
                      {assigneeSearchPending ? "Searching..." : "No matching people."}
                    </p>
                  ) : showAssigneeSearch ? (
                    <p className="px-1 py-1 text-xs text-muted-foreground">
                      {candidatesQuery.isPending ? "Loading people..." : "Search to find people."}
                    </p>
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
