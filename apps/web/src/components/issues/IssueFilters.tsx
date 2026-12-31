/**
 * Sort, state switch, server-side filter menus, and removable filter chips for
 * the Issues list. All filter state lives in the URL.
 */
import type { IssueSort, IssueState, IssueProviderKind } from "@threadlines/contracts";
import { defaultSourceControlHost } from "@threadlines/shared/sourceControl";
import { ArrowUpDownIcon, ChevronDownIcon, SlidersHorizontalIcon, XIcon } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { cn } from "../../lib/utils";
import { PullRequestActorAvatar } from "../pull-requests/pullRequestPresentation";
import { pullRequestLabelColor } from "../pull-requests/pullRequests.logic";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import {
  Menu,
  MenuCheckboxItem,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
  MENU_PICK_ITEM_CLASS_NAME,
  MENU_PICK_ITEM_SELECTED_CLASS_NAME,
} from "../ui/menu";
import { issueFilterChips } from "./issueFilterChips";
import {
  ISSUE_PROVIDER_LABELS,
  ISSUE_SORT_LABELS,
  hasIssueLabel,
  toggleIssueLabel,
  type IssueEntry,
  type IssueFilters,
  type ScopedIssueContainer,
  type ScopedIssueHostStatus,
} from "./issues.logic";

const MAX_LIST_CHOICES = 14;
const CARET_KEYS = new Set(["ArrowLeft", "ArrowRight", "Home", "End"]);

const SORT_OPTIONS: readonly { readonly value: IssueSort; readonly label: string }[] = (
  ["updated", "created", "oldest"] as const
).map((value) => ({ value, label: ISSUE_SORT_LABELS[value] }));

const PROVIDER_OPTIONS: readonly {
  readonly value: IssueProviderKind | "";
  readonly label: string;
}[] = [
  { value: "", label: "All providers" },
  { value: "github", label: ISSUE_PROVIDER_LABELS.github },
  { value: "gitlab", label: ISSUE_PROVIDER_LABELS.gitlab },
  { value: "azure-devops", label: ISSUE_PROVIDER_LABELS["azure-devops"] },
  { value: "gitea", label: ISSUE_PROVIDER_LABELS.gitea },
  { value: "jira", label: ISSUE_PROVIDER_LABELS.jira },
];

/** Compact Open / Closed selector for the Issues toolbar. */
export function IssueStateToggle({
  state,
  onStateChange,
}: {
  readonly state: IssueState;
  readonly onStateChange: (state: IssueState) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Issue state"
      data-testid="issues-state-toggle"
      className="inline-flex h-7.5 shrink-0 items-center rounded-md bg-muted/70 p-0.5 text-xs select-none sm:h-6.5"
    >
      {(["open", "closed"] as const).map((value) => {
        const active = state === value;
        return (
          <button
            key={value}
            type="button"
            aria-pressed={active}
            data-testid={`issues-state-${value}`}
            className={cn(
              "flex h-full cursor-pointer items-center rounded px-2 transition-colors focus-ring",
              active
                ? "bg-background font-medium text-foreground shadow-2xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => onStateChange(value)}
          >
            {value === "open" ? "Open" : "Closed"}
          </button>
        );
      })}
    </div>
  );
}

export function IssueSortMenu({
  sort,
  onSortChange,
}: {
  readonly sort: IssueSort;
  readonly onSortChange: (sort: IssueSort) => void;
}) {
  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="h-7.5 shrink-0 text-muted-foreground hover:text-foreground sm:h-6.5"
            data-testid="issues-sort"
          />
        }
      >
        <ArrowUpDownIcon />
        Sort
        <ChevronDownIcon className="size-3 opacity-60" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-52">
        <MenuRadioGroup value={sort} onValueChange={(value) => onSortChange(value as IssueSort)}>
          {SORT_OPTIONS.map((option) => (
            <MenuRadioItem key={option.value} value={option.value}>
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </MenuPopup>
    </Menu>
  );
}

export function IssueFiltersButton({
  filters,
  entries,
  containers,
  hosts,
  onFiltersChange,
}: {
  readonly filters: IssueFilters;
  readonly entries: readonly IssueEntry[];
  readonly containers: readonly ScopedIssueContainer[];
  readonly hosts: readonly ScopedIssueHostStatus[];
  readonly onFiltersChange: (filters: IssueFilters) => void;
}) {
  const activeCount = issueFilterChips(filters).length;

  return (
    <Menu>
      <MenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="h-7.5 shrink-0 text-muted-foreground hover:text-foreground sm:h-6.5"
            data-testid="issues-filters"
          />
        }
      >
        <SlidersHorizontalIcon />
        <span className="inline-flex items-baseline gap-1.5">
          Filters
          {activeCount > 0 ? (
            <span className="font-mono text-[10px] tabular-nums text-muted-foreground">
              {activeCount}
            </span>
          ) : null}
        </span>
        <ChevronDownIcon className="size-3 opacity-60" />
      </MenuTrigger>
      <MenuPopup align="end" className="w-60">
        <IssueFiltersMenuContent
          filters={filters}
          entries={entries}
          containers={containers}
          hosts={hosts}
          onFiltersChange={onFiltersChange}
        />
      </MenuPopup>
    </Menu>
  );
}

function IssueFiltersMenuContent({
  filters,
  entries,
  containers,
  hosts,
  onFiltersChange,
}: {
  readonly filters: IssueFilters;
  readonly entries: readonly IssueEntry[];
  readonly containers: readonly ScopedIssueContainer[];
  readonly hosts: readonly ScopedIssueHostStatus[];
  readonly onFiltersChange: (filters: IssueFilters) => void;
}) {
  const hostChoices = useMemo(() => {
    const set = new Set<string>();
    for (const host of hosts) {
      if (host.provider !== "bitbucket") set.add(host.host);
    }
    for (const container of containers) set.add(container.host);
    for (const entry of entries) set.add(entry.host);
    return [...set].toSorted((a, b) => a.localeCompare(b));
  }, [containers, entries, hosts]);

  const containerChoices = useMemo(() => {
    const byKey = new Map<
      string,
      {
        readonly key: string;
        readonly provider: IssueProviderKind;
        readonly host: string;
        readonly container: string;
        readonly baseLabel: string;
        readonly inWorkspace: boolean;
      }
    >();
    for (const container of containers) {
      const key = `${container.provider}|${container.host.toLowerCase()}|${container.container.toLowerCase()}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          provider: container.provider,
          host: container.host,
          container: container.container,
          baseLabel: container.label,
          inWorkspace: container.inWorkspace,
        });
      }
    }
    for (const entry of entries) {
      const key = `${entry.provider}|${entry.host.toLowerCase()}|${entry.container.toLowerCase()}`;
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          provider: entry.provider,
          host: entry.host,
          container: entry.container,
          baseLabel: entry.container,
          inWorkspace: entry.inWorkspace,
        });
      }
    }
    const countByContainer = new Map<string, number>();
    for (const item of byKey.values()) {
      const lower = item.container.toLowerCase();
      countByContainer.set(lower, (countByContainer.get(lower) ?? 0) + 1);
    }
    return [...byKey.values()]
      .map((item) => {
        const isDuplicate = (countByContainer.get(item.container.toLowerCase()) ?? 0) > 1;
        const defaultHost = defaultSourceControlHost(item.provider);
        const showHostPrefix =
          item.provider !== "jira" &&
          (isDuplicate || !defaultHost || item.host.toLowerCase() !== defaultHost.toLowerCase());
        const label =
          item.provider === "jira"
            ? isDuplicate
              ? `${item.baseLabel} · ${item.host.replace(/\.atlassian\.net$/iu, "")}`
              : item.baseLabel
            : showHostPrefix
              ? `${item.host}/${item.baseLabel}`
              : item.baseLabel;
        return {
          key: item.key,
          provider: item.provider,
          host: item.host,
          container: item.container,
          label,
          inWorkspace: item.inWorkspace,
          isDuplicate,
        };
      })
      .toSorted(
        (a, b) => Number(b.inWorkspace) - Number(a.inWorkspace) || a.label.localeCompare(b.label),
      );
  }, [containers, entries]);

  const labelChoices = useMemo(() => {
    const byLower = new Map<string, { readonly name: string; readonly color: string | null }>();
    for (const entry of entries) {
      for (const label of entry.labels) {
        const key = label.name.toLowerCase();
        if (!byLower.has(key)) {
          byLower.set(key, { name: label.name, color: label.color });
        }
      }
    }
    return [...byLower.values()].toSorted((a, b) => a.name.localeCompare(b.name));
  }, [entries]);

  const authorChoices = useMemo(() => {
    const byLower = new Map<
      string,
      { readonly login: string; readonly avatarUrl: string | null }
    >();
    for (const entry of entries) {
      if (!entry.author) continue;
      const key = entry.author.login.toLowerCase();
      if (!byLower.has(key)) {
        byLower.set(key, { login: entry.author.login, avatarUrl: entry.author.avatarUrl });
      }
    }
    return [...byLower.values()].toSorted((a, b) => a.login.localeCompare(b.login));
  }, [entries]);

  const assigneeChoices = useMemo(() => {
    const byLower = new Map<
      string,
      { readonly login: string; readonly avatarUrl: string | null }
    >();
    for (const entry of entries) {
      for (const assignee of entry.assignees) {
        const key = assignee.login.toLowerCase();
        if (!byLower.has(key)) {
          byLower.set(key, { login: assignee.login, avatarUrl: assignee.avatarUrl });
        }
      }
    }
    return [...byLower.values()].toSorted((a, b) => a.login.localeCompare(b.login));
  }, [entries]);

  return (
    <>
      <MenuCheckboxItem
        checked={filters.workspaceOnly}
        closeOnClick={false}
        onCheckedChange={(checked) =>
          onFiltersChange({ ...filters, workspaceOnly: Boolean(checked) })
        }
      >
        In workspace only
      </MenuCheckboxItem>

      <MenuSeparator />

      <ContainerSubmenu
        containers={containerChoices}
        value={filters.container}
        selectedHost={filters.host}
        selectedProvider={filters.provider}
        hasMultipleHosts={hostChoices.length > 1}
        onChange={(next) =>
          onFiltersChange({
            ...filters,
            container: next.container,
            ...(next.host !== undefined ? { host: next.host } : {}),
            ...(next.provider !== undefined ? { provider: next.provider } : {}),
          })
        }
      />

      <FilterSubmenu
        label="Provider"
        value={filters.provider ? ISSUE_PROVIDER_LABELS[filters.provider] : "All"}
      >
        <MenuRadioGroup
          value={filters.provider}
          onValueChange={(value) =>
            onFiltersChange({
              ...filters,
              provider: (value as IssueProviderKind | "") ?? "",
            })
          }
        >
          {PROVIDER_OPTIONS.map((option) => (
            <MenuRadioItem key={option.value || "all"} value={option.value}>
              {option.label}
            </MenuRadioItem>
          ))}
        </MenuRadioGroup>
      </FilterSubmenu>

      {hostChoices.length > 1 ? (
        <FilterSubmenu label="Host" value={filters.host || "All hosts"}>
          <MenuRadioGroup
            value={filters.host}
            onValueChange={(host) => onFiltersChange({ ...filters, host: String(host) })}
          >
            <MenuRadioItem value="">All hosts</MenuRadioItem>
            {hostChoices.map((host) => (
              <MenuRadioItem key={host} value={host}>
                <span className="min-w-0 truncate">{host}</span>
              </MenuRadioItem>
            ))}
          </MenuRadioGroup>
        </FilterSubmenu>
      ) : null}

      <MenuSeparator />

      <LabelsSubmenu
        labels={labelChoices}
        value={filters.labels}
        onChange={(labels) => onFiltersChange({ ...filters, labels })}
      />
      <ActorSubmenu
        label="Author"
        searchLabel="Filter by author"
        actors={authorChoices}
        value={filters.author}
        onChange={(author) => onFiltersChange({ ...filters, author })}
      />
      <ActorSubmenu
        label="Assignee"
        searchLabel="Filter by assignee"
        actors={assigneeChoices}
        value={filters.assignee}
        onChange={(assignee) => onFiltersChange({ ...filters, assignee })}
      />
    </>
  );
}

function FilterSubmenu({
  label,
  value,
  children,
}: {
  readonly label: string;
  readonly value: string;
  readonly children: ReactNode;
}) {
  return (
    <MenuSub>
      <MenuSubTrigger>
        <span className="min-w-0 flex-1">{label}</span>
        <span className="min-w-0 max-w-28 shrink truncate text-xs text-muted-foreground">
          {value}
        </span>
      </MenuSubTrigger>
      <MenuSubPopup className="w-60">{children}</MenuSubPopup>
    </MenuSub>
  );
}

function ContainerSubmenu({
  containers,
  value,
  selectedHost,
  selectedProvider,
  hasMultipleHosts,
  onChange,
}: {
  readonly containers: readonly {
    readonly key: string;
    readonly provider: IssueProviderKind;
    readonly host: string;
    readonly container: string;
    readonly label: string;
    readonly inWorkspace: boolean;
    readonly isDuplicate: boolean;
  }[];
  readonly value: string;
  readonly selectedHost: string;
  readonly selectedProvider: IssueProviderKind | "";
  readonly hasMultipleHosts: boolean;
  readonly onChange: (next: {
    readonly container: string;
    readonly host?: string;
    readonly provider?: IssueProviderKind | "";
  }) => void;
}) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const matching = containers
    .filter(
      (item) =>
        item.container.toLowerCase().includes(needle) ||
        item.label.toLowerCase().includes(needle) ||
        item.host.toLowerCase().includes(needle),
    )
    .slice(0, MAX_LIST_CHOICES);

  const normalizedValue = value.trim().toLowerCase();
  const normalizedHost = selectedHost.trim().toLowerCase();
  const activeChoice =
    normalizedValue.length === 0
      ? null
      : (containers.find(
          (item) =>
            item.container.toLowerCase() === normalizedValue &&
            (normalizedHost.length === 0 || item.host.toLowerCase() === normalizedHost) &&
            (selectedProvider === "" || item.provider === selectedProvider),
        ) ??
        containers.find((item) => item.container.toLowerCase() === normalizedValue) ??
        null);

  return (
    <FilterSubmenu
      label="Repository"
      value={value.trim() === "" ? "All" : (activeChoice?.label ?? value.trim())}
    >
      <FilterSearchInput
        label="Filter by repository or project"
        placeholder="Search repositories"
        value={search}
        onChange={setSearch}
        onEnter={() => {
          if (search.trim()) onChange({ container: search.trim() });
        }}
      />
      <MenuRadioGroup
        value={activeChoice ? activeChoice.key : normalizedValue}
        onValueChange={(next) => {
          const nextValue = String(next);
          if (nextValue === "") {
            onChange({ container: "" });
            return;
          }
          const picked = containers.find((item) => item.key === nextValue);
          if (!picked) {
            onChange({ container: nextValue });
            return;
          }
          const defaultHost = defaultSourceControlHost(picked.provider);
          const needsHost =
            picked.isDuplicate ||
            (normalizedHost.length > 0 && normalizedHost !== picked.host.toLowerCase()) ||
            (hasMultipleHosts &&
              (!defaultHost || picked.host.toLowerCase() !== defaultHost.toLowerCase()));
          const needsProvider = selectedProvider !== "" && selectedProvider !== picked.provider;
          onChange({
            container: picked.container,
            ...(needsHost ? { host: picked.host } : {}),
            ...(needsProvider ? { provider: picked.provider } : {}),
          });
        }}
      >
        <MenuRadioItem value="">All repositories</MenuRadioItem>
        {matching.map((item) => (
          <MenuRadioItem key={item.key} value={item.key}>
            <span className="min-w-0 flex-1 truncate">{item.label}</span>
            {item.inWorkspace ? (
              <span className="shrink-0 font-mono text-[10px] text-muted-foreground">local</span>
            ) : null}
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </FilterSubmenu>
  );
}

function ActorSubmenu({
  label,
  searchLabel,
  actors,
  value,
  onChange,
}: {
  readonly label: string;
  readonly searchLabel: string;
  readonly actors: readonly { readonly login: string; readonly avatarUrl: string | null }[];
  readonly value: string;
  readonly onChange: (login: string) => void;
}) {
  const [search, setSearch] = useState("");
  const selected = value.trim().toLowerCase();
  const needle = search.trim().toLowerCase();
  const matching = actors
    .filter((actor) => actor.login.toLowerCase().includes(needle))
    .toSorted(
      (left, right) =>
        Number(right.login.toLowerCase() === selected) -
        Number(left.login.toLowerCase() === selected),
    )
    .slice(0, MAX_LIST_CHOICES);

  return (
    <FilterSubmenu label={label} value={value.trim() === "" ? "Anyone" : value.trim()}>
      <FilterSearchInput
        label={searchLabel}
        placeholder="Type a login and press Enter"
        value={search}
        onChange={setSearch}
        onEnter={() => {
          if (search.trim()) onChange(search.trim());
        }}
      />
      <MenuRadioGroup
        value={selected}
        onValueChange={(next) => {
          const found = actors.find((actor) => actor.login.toLowerCase() === next);
          onChange(found?.login ?? String(next));
        }}
      >
        <MenuRadioItem value="">Anyone</MenuRadioItem>
        {matching.map((actor) => (
          <MenuRadioItem key={actor.login} value={actor.login.toLowerCase()}>
            <PullRequestActorAvatar
              actor={{ login: actor.login, isBot: false, avatarUrl: actor.avatarUrl }}
            />
            <span className="min-w-0 truncate">{actor.login}</span>
          </MenuRadioItem>
        ))}
      </MenuRadioGroup>
    </FilterSubmenu>
  );
}

function LabelsSubmenu({
  labels,
  value,
  onChange,
}: {
  readonly labels: readonly { readonly name: string; readonly color: string | null }[];
  readonly value: string;
  readonly onChange: (labels: string) => void;
}) {
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const matching = labels
    .filter((label) => label.name.toLowerCase().includes(needle))
    .slice(0, MAX_LIST_CHOICES);

  return (
    <FilterSubmenu label="Labels" value={value.trim() === "" ? "Any" : value.trim()}>
      <FilterSearchInput
        label="Search or add label filter"
        placeholder="Search or press Enter"
        value={search}
        onChange={setSearch}
        onEnter={() => {
          if (!search.trim()) return;
          onChange(toggleIssueLabel(value, search.trim()));
          setSearch("");
        }}
      />
      <MenuItem
        className={cn(
          MENU_PICK_ITEM_CLASS_NAME,
          value.trim() === "" && MENU_PICK_ITEM_SELECTED_CLASS_NAME,
        )}
        onClick={() => onChange("")}
      >
        Any
      </MenuItem>
      {matching.map((label) => {
        const dot = pullRequestLabelColor(label.color);
        return (
          <MenuCheckboxItem
            key={label.name}
            checked={hasIssueLabel(value, label.name)}
            closeOnClick={false}
            onCheckedChange={() => onChange(toggleIssueLabel(value, label.name))}
          >
            <span className="flex min-w-0 items-center gap-1.5">
              <span
                aria-hidden
                className="size-2 shrink-0 rounded-full bg-muted-foreground"
                {...(dot ? { style: { backgroundColor: dot } } : {})}
              />
              <span className="min-w-0 truncate">{label.name}</span>
            </span>
          </MenuCheckboxItem>
        );
      })}
    </FilterSubmenu>
  );
}

function FilterSearchInput({
  label,
  placeholder,
  value,
  onChange,
  onEnter,
}: {
  readonly label: string;
  readonly placeholder: string;
  readonly value: string;
  readonly onChange: (value: string) => void;
  readonly onEnter?: () => void;
}) {
  const input = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const frame = requestAnimationFrame(() => input.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, []);

  return (
    <div className="p-1">
      <Input
        ref={input}
        size="sm"
        value={value}
        aria-label={label}
        placeholder={placeholder}
        spellCheck={false}
        autoComplete="off"
        onChange={(event) => onChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && onEnter && value.trim().length > 0) {
            event.preventDefault();
            event.stopPropagation();
            onEnter();
            return;
          }
          if (event.key.length === 1 || CARET_KEYS.has(event.key)) {
            event.stopPropagation();
          }
        }}
      />
    </div>
  );
}

export function IssueFilterChipsRow({
  filters,
  onFiltersChange,
}: {
  readonly filters: IssueFilters;
  readonly onFiltersChange: (filters: IssueFilters) => void;
}) {
  const chips = issueFilterChips(filters);
  if (chips.length === 0) {
    return null;
  }

  return (
    <div
      className="mt-2 flex min-w-0 flex-wrap items-center gap-y-1 text-xs text-muted-foreground"
      data-testid="issues-filter-chips"
    >
      {chips.map((chip) => (
        <span
          key={chip.id}
          className="flex min-w-0 items-center gap-1 border-l border-border/50 pl-2 pr-2 first:border-l-0 first:pl-0"
        >
          <span className="min-w-0 truncate">{chip.label}</span>
          <button
            type="button"
            className="inline-flex shrink-0 cursor-pointer items-center justify-center rounded-sm text-muted-foreground transition-colors hover:text-foreground focus-ring pointer-coarse:p-2"
            aria-label={`Remove filter ${chip.label}`}
            onClick={() => onFiltersChange(chip.next)}
          >
            <XIcon aria-hidden className="size-3" />
          </button>
        </span>
      ))}
    </div>
  );
}
