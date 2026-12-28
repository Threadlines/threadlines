"use client";

import {
  inferDefaultProjectsBaseDirectory,
  scopedProjectKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@threadlines/client-runtime";
import {
  type EnvironmentId,
  type ScopedProjectRef,
  type SourceControlDiscoveryResult,
  type SourceControlProviderKind,
  type SourceControlRepositoryInfo,
} from "@threadlines/contracts";
import { deriveRepositoryDirectoryName, normalizeGitRemoteUrl } from "@threadlines/shared/git";
import {
  canonicalSourceControlHost,
  defaultSourceControlHost,
  normalizeSourceControlAuthHost,
  resolveRemoteCloneProtocol,
} from "@threadlines/shared/sourceControl";
import type { PlaceId } from "@threadlines/shared/appPlaces";
import { shortenHomePath } from "@threadlines/shared/path";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import * as Option from "effect/Option";
import {
  ArrowDownIcon,
  ArrowLeftIcon,
  ArrowUpIcon,
  CornerDownLeftIcon,
  CornerLeftUpIcon,
  DeleteIcon,
  FolderIcon,
  FolderPlusIcon,
  LinkIcon,
} from "lucide-react";
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { useShallow } from "zustand/react/shallow";

import { readEnvironmentApi } from "../../environmentApi";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import {
  hasSavedEnvironmentRegistryHydrated,
  useSavedEnvironmentRuntimeStore,
  waitForSavedEnvironmentRegistryHydration,
} from "../../environments/runtime";
import { isHostedStaticApp } from "../../hostedPairing";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useSettings } from "../../hooks/useSettings";
import { resolveDialogReturnFocus } from "../../lib/dialogReturnFocus";
import {
  gitCloneRepositoryMutationOptions,
  runGitMutation,
  vcsInitFailureReason,
} from "../../lib/gitReactQuery";
import {
  appendBrowsePathSegment,
  canNavigateUp,
  defaultHomeBrowsePath,
  ensureBrowseDirectoryPath,
  findProjectByPath,
  getBrowseDirectoryPath,
  getBrowseLeafPathSegment,
  getBrowseParentPath,
  hasTrailingPathSeparator,
  inferProjectTitleFromPath,
  isCaseInsensitivePlatform,
  isExplicitRelativeProjectPath,
  isFilesystemBrowseQuery,
  isUnsupportedWindowsProjectPath,
  joinProjectPath,
  resolveCloneDestinationPathForDispatch,
  resolveProjectPathForDispatch,
  validateNewProjectFolderName,
} from "../../lib/projectPaths";
import { useConnectedComputerCapability } from "../../environments/computerCapabilities";
import {
  getSourceControlDiscoverySnapshot,
  refreshSourceControlDiscovery,
} from "../../lib/sourceControlDiscoveryState";
import { getLatestThreadForProject } from "../../lib/threadSort";
import { cn, isMacPlatform, newCommandId, newProjectId } from "../../lib/utils";
import { waitForProjectInStore } from "../../lib/waitForProject";
import { readLocalApi } from "../../localApi";
import { nextPlaceArrivalHash } from "../../placeArrival";
import { useServerKeybindings } from "../../rpc/serverState";
import {
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  useStore,
} from "../../store";
import { buildThreadRouteParams } from "../../threadRoutes";
import { useWorktreePickupStore } from "../../worktreePickup";
import {
  ADDON_ICON_CLASS,
  filterCommandPaletteGroups,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
  type CommandPaletteView,
} from "../CommandPalette.logic";
import { CommandPaletteResults } from "../CommandPaletteResults";
import { addComputerNotConnectedNotice } from "../computerConnectionNotices";
import { editorLabel } from "../../editorLabels";
import { AzureDevOpsIcon, BitbucketIcon, GiteaIcon, GitHubIcon, GitLabIcon } from "../Icons";
import { Button } from "../ui/button";
import {
  COMMAND_GROUP_CLASS,
  COMMAND_ROW_CLASS,
  COMMAND_SECTION_LABEL_CLASS,
  Command,
  CommandDialogPopup,
  CommandFooter,
  CommandInput,
  CommandPanel,
  CommandTitle,
} from "../ui/command";
import { Kbd, KbdGroup } from "../ui/kbd";
import { Spinner } from "../ui/spinner";
import { failureNotice, stackedThreadToast, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  ADD_PROJECT_PATH_PLACEHOLDER,
  buildBrowseGroups,
  filterBrowseEntries,
  resolveAddProjectUnavailableGuidance,
} from "./addProject.logic";
import {
  resolveEnvironmentBrowsePlatform,
  useAddProjectEnvironmentOptions,
  useEnvironmentBrowsePlatform,
} from "./addProjectComputers";
import { finishAddProject, useAddProjectStore, type AddProjectSession } from "./addProjectStore";
import { NewProjectStep } from "./NewProjectStep";

const EMPTY_BROWSE_ENTRIES: never[] = [];
const BROWSE_STALE_TIME_MS = 30_000;
const REMOTE_REPOSITORY_LIST_LIMIT = 100;
const REMOTE_REPOSITORY_LIST_STALE_TIME_MS = 60_000;

/** A step of the dialog, and the computer it is adding on (null: the default one). */
interface AddProjectView extends CommandPaletteView {
  readonly environmentId: EnvironmentId | null;
}

type AddProjectRemoteProviderKind = Extract<
  SourceControlProviderKind,
  "github" | "gitlab" | "bitbucket" | "azure-devops" | "gitea"
>;
type AddProjectRemoteSource = AddProjectRemoteProviderKind | "url";

type AddProjectCloneFlow =
  | {
      readonly step: "repository";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
      readonly host?: string;
    }
  | {
      readonly step: "confirm";
      readonly environmentId: EnvironmentId;
      readonly source: AddProjectRemoteSource;
      readonly host?: string;
      readonly repositoryInput: string;
      readonly repository: SourceControlRepositoryInfo | null;
      readonly remoteUrl: string;
    };

interface AddProjectCreateFlow {
  readonly environmentId: EnvironmentId;
  readonly name: string;
  readonly location: string;
  readonly initializeGit: boolean;
  readonly vcsKind: "git" | "jj";
  readonly pickingLocation: boolean;
}

const REMOTE_PROJECT_SOURCES: ReadonlyArray<AddProjectRemoteSource> = [
  "url",
  "github",
  "gitlab",
  "bitbucket",
  "azure-devops",
  "gitea",
];
const REMOTE_PROJECT_PROVIDER_SOURCES: ReadonlyArray<AddProjectRemoteProviderKind> = [
  "github",
  "gitlab",
  "bitbucket",
  "azure-devops",
  "gitea",
];

function remoteProjectSourceLabel(source: AddProjectRemoteSource): string {
  switch (source) {
    case "github":
      return "GitHub";
    case "gitlab":
      return "GitLab";
    case "bitbucket":
      return "Bitbucket";
    case "azure-devops":
      return "Azure DevOps";
    case "gitea":
      return "Gitea / Forgejo";
    case "url":
      return "Git URL";
  }
}

function remoteProjectSourcePathHint(source: AddProjectRemoteSource): string {
  switch (source) {
    case "github":
      return "owner/repo";
    case "gitlab":
      return "group/project";
    case "bitbucket":
      return "workspace/repository";
    case "azure-devops":
      return "org/project/repository";
    case "gitea":
      return "owner/repo";
    case "url":
      return "URL";
  }
}

function remoteProjectSourceProvider(
  source: AddProjectRemoteSource,
): AddProjectRemoteProviderKind | null {
  return source === "url" ? null : source;
}

function remoteProjectSourceIcon(source: AddProjectRemoteSource, className: string): ReactNode {
  switch (source) {
    case "github":
      return <GitHubIcon className={className} />;
    case "gitlab":
      return <GitLabIcon className={className} />;
    case "bitbucket":
      return <BitbucketIcon className={className} />;
    case "azure-devops":
      return <AzureDevOpsIcon className={className} />;
    case "gitea":
      return <GiteaIcon className={className} />;
    case "url":
      return <LinkIcon className={className} />;
  }
}

function remoteProjectInputPlaceholder(flow: AddProjectCloneFlow | null): string | null {
  if (!flow) return null;
  if (flow.step === "confirm") return null;
  if (flow.source === "url") {
    return "Enter Git clone URL";
  }
  return `Enter ${remoteProjectSourceLabel(flow.source)} repository (${remoteProjectSourcePathHint(flow.source)})`;
}

/** The ones ready to use first, each group in the list's own order: GitHub leads. */
function sortAddProjectProviderSources(
  readinessBySource: AddProjectRemoteSourceReadiness,
): ReadonlyArray<AddProjectRemoteProviderKind> {
  return REMOTE_PROJECT_PROVIDER_SOURCES.toSorted((left, right) => {
    const leftReady = readinessBySource[left].ready;
    const rightReady = readinessBySource[right].ready;
    if (leftReady !== rightReady) {
      return leftReady ? -1 : 1;
    }
    return 0;
  });
}

type AddProjectRemoteSourceReadiness = Record<
  AddProjectRemoteSource,
  { readonly ready: boolean; readonly hint: string | null }
>;

function normalizeAddProjectProviderHost(
  provider: SourceControlProviderKind,
  host: string | null | undefined,
): string | null {
  if (provider === "gitea") {
    return typeof host === "string" ? normalizeSourceControlAuthHost(host) : null;
  }
  return canonicalSourceControlHost(host);
}

function authenticatedHostsForProvider(
  discovery: SourceControlDiscoveryResult | null | undefined,
  provider: AddProjectRemoteProviderKind,
): ReadonlyArray<string> {
  const discovered = discovery?.sourceControlProviders.find((item) => item.kind === provider);
  if (!discovered) {
    return [];
  }
  const defaultHost = defaultSourceControlHost(provider);
  const byHost = new Map<string, { readonly host: string; readonly active: boolean }>();
  for (const account of discovered.auth.accounts ?? []) {
    if (account.status !== "authenticated") {
      continue;
    }
    const host = normalizeAddProjectProviderHost(provider, account.host);
    if (host === null) {
      continue;
    }
    const existing = byHost.get(host);
    if (!existing || account.active === true) {
      byHost.set(host, { host, active: account.active === true });
    }
  }
  if (byHost.size === 0 && discovered.auth.status === "authenticated") {
    const singleHost = normalizeAddProjectProviderHost(
      provider,
      Option.getOrNull(discovered.auth.host),
    );
    if (singleHost !== null) {
      byHost.set(singleHost, { host: singleHost, active: true });
    }
  }
  return [...byHost.values()]
    .toSorted((left, right) => {
      if (defaultHost !== null) {
        if (left.host === defaultHost && right.host !== defaultHost) return -1;
        if (right.host === defaultHost && left.host !== defaultHost) return 1;
      }
      if (left.active !== right.active) {
        return left.active ? -1 : 1;
      }
      return left.host.localeCompare(right.host);
    })
    .map((entry) => entry.host);
}

function buildAddProjectRemoteSourceReadiness(
  discovery: SourceControlDiscoveryResult | null,
): AddProjectRemoteSourceReadiness {
  const unavailable = {
    ready: false,
    hint: "Threadlines hasn't checked this yet. Check it in Settings, under Source Control.",
  } as const;
  const defaultReadiness: AddProjectRemoteSourceReadiness = {
    url: { ready: true, hint: null },
    github: unavailable,
    gitlab: unavailable,
    bitbucket: unavailable,
    "azure-devops": unavailable,
    gitea: unavailable,
  };

  if (!discovery) {
    return defaultReadiness;
  }

  const providerByKind = new Map(
    discovery.sourceControlProviders.map((provider) => [provider.kind, provider]),
  );
  if (discovery.versionControlSystems.some((it) => it.kind === "git" && it.status === "missing")) {
    const needsGit = {
      ready: false,
      hint: "Cloning needs Git, which isn't installed on this computer. Set it up in Settings, under Source Control.",
    } as const;
    return {
      url: needsGit,
      github: needsGit,
      gitlab: needsGit,
      bitbucket: needsGit,
      "azure-devops": needsGit,
      gitea: needsGit,
    };
  }

  const readiness = { ...defaultReadiness };

  for (const source of REMOTE_PROJECT_SOURCES) {
    const kind = remoteProjectSourceProvider(source);
    if (!kind) continue;
    const provider = providerByKind.get(kind);
    if (!provider) {
      readiness[source] = unavailable;
      continue;
    }
    if (provider.status !== "available") {
      readiness[source] = { ready: false, hint: provider.installHint };
      continue;
    }
    const hasAuthenticatedAccount = (provider.auth.accounts ?? []).some(
      (account) => account.status === "authenticated",
    );
    if (provider.auth.status === "unauthenticated" && !hasAuthenticatedAccount) {
      readiness[source] = {
        ready: false,
        hint:
          Option.getOrNull(provider.auth.detail) ??
          `You aren't signed in to ${provider.label}. Sign in from Settings, under Source Control.`,
      };
      continue;
    }
    // With only self-hosted sign-ins and none of them reachable, browsing would
    // quietly look on github.com or gitlab.com instead.
    const uncheckedHosts = [
      ...Option.toArray(provider.auth.host),
      ...(provider.auth.accounts ?? [])
        .filter((account) => account.status === "unknown")
        .map((account) => account.host),
    ];
    if (
      (kind === "github" || kind === "gitlab") &&
      provider.auth.status === "unknown" &&
      uncheckedHosts.length > 0 &&
      !uncheckedHosts.includes(defaultSourceControlHost(kind) ?? "")
    ) {
      readiness[source] = {
        ready: false,
        hint:
          Option.getOrNull(provider.auth.detail) ??
          `Couldn't reach your ${provider.label} host. Open Settings -> Source Control to check again.`,
      };
      continue;
    }
    if (kind === "gitea" && authenticatedHostsForProvider(discovery, "gitea").length === 0) {
      readiness[source] = {
        ready: false,
        hint:
          Option.getOrNull(provider.auth.detail) ??
          "No reachable Gitea / Forgejo hosts. Open Settings -> Source Control to check your connection.",
      };
      continue;
    }
    readiness[source] = { ready: true, hint: null };
  }

  return readiness;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "An error occurred.";
}

function sourceControlRepositoryComparisonKeys(
  repository: SourceControlRepositoryInfo,
): ReadonlyArray<string> {
  return [repository.sshUrl, repository.url]
    .map((remoteUrl) => normalizeGitRemoteUrl(remoteUrl))
    .filter((key) => key.length > 0);
}

function getAddProjectCloneDirectoryName(
  input: Extract<AddProjectCloneFlow, { readonly step: "confirm" }>,
): string | null {
  return (
    deriveRepositoryDirectoryName(input.repository?.nameWithOwner) ??
    deriveRepositoryDirectoryName(input.remoteUrl) ??
    deriveRepositoryDirectoryName(input.repositoryInput)
  );
}

/**
 * Says a project was added after the dialog that started it went away, with
 * a button that opens it.
 */
function announceProjectAdded(title: string, openProject: () => Promise<void>): void {
  toastManager.add(
    stackedThreadToast({
      type: "success",
      title: `Added ${title}`,
      actionProps: {
        children: "Open",
        onClick: () => {
          void openProject();
        },
      },
      actionVariant: "outline",
    }),
  );
}

/**
 * The open Add project dialog: pick a computer and a source, then browse to a
 * folder or clone a repository. Loaded on demand by AddProjectDialog, which
 * owns the session; mounted once per session.
 */
export function OpenAddProjectDialog({ session }: { session: AddProjectSession }) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const settings = useSettings();
  const keybindings = useServerKeybindings();
  const { activeDraftThread, activeThread, handleNewThread } = useHandleNewThread();
  const projects = useStore(useShallow(selectProjectsAcrossEnvironments));
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const savedEnvironmentRuntimeById = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const addProjectEnvironmentOptions = useAddProjectEnvironmentOptions();
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [highlightedItemValue, setHighlightedItemValue] = useState<string | null>(null);
  const [viewStack, setViewStack] = useState<AddProjectView[]>([]);
  const currentView = viewStack.at(-1) ?? null;
  const [browseGeneration, setBrowseGeneration] = useState(0);
  const [isPickingProjectFolder, setIsPickingProjectFolder] = useState(false);
  const [addProjectCloneFlow, setAddProjectCloneFlow] = useState<AddProjectCloneFlow | null>(null);
  const [addProjectCreateFlow, setAddProjectCreateFlow] = useState<AddProjectCreateFlow | null>(
    null,
  );
  const [isCreatingNewProject, setIsCreatingNewProject] = useState(false);
  const [newProjectSubmitError, setNewProjectSubmitError] = useState<string | null>(null);
  const [isRemoteProjectLookingUp, setIsRemoteProjectLookingUp] = useState(false);
  const [isRemoteProjectCloning, setIsRemoteProjectCloning] = useState(false);
  const cloneAbortRef = useRef<AbortController | null>(null);
  const cloneFailureNoticeRef = useRef<string | null>(null);
  // The clone step on screen now, for a lookup that answers after the user
  // went Back or picked another computer.
  const cloneFlowRef = useRef<AddProjectCloneFlow | null>(null);
  useEffect(() => {
    cloneFlowRef.current = addProjectCloneFlow;
  }, [addProjectCloneFlow]);
  const closeDialog = useCallback(() => {
    useAddProjectStore.getState().closeSession(session.id);
  }, [session.id]);

  const defaultAddProjectEnvironmentId = addProjectEnvironmentOptions[0]?.environmentId ?? null;
  const browseEnvironmentId =
    addProjectCreateFlow?.environmentId ??
    currentView?.environmentId ??
    defaultAddProjectEnvironmentId;
  const browseEnvironmentPlatform = useEnvironmentBrowsePlatform(browseEnvironmentId);
  const isNewProjectFormStep =
    addProjectCreateFlow !== null && !addProjectCreateFlow.pickingLocation;
  const isCreateLocationBrowseStep =
    addProjectCreateFlow !== null && addProjectCreateFlow.pickingLocation;
  const isRemoteProjectCloneFlow = addProjectCloneFlow !== null;
  const isRemoteProjectRepositoryStep = addProjectCloneFlow?.step === "repository";
  const isBrowsing =
    !isNewProjectFormStep &&
    !isRemoteProjectRepositoryStep &&
    isFilesystemBrowseQuery(query, browseEnvironmentPlatform);
  // The first step has no step before it to go back to; picking a location
  // from New project always has New project to return to.
  const isSubmenu = viewStack.length > 1 || isCreateLocationBrowseStep;
  const getEnvironmentPlatform = useCallback(
    (environmentId: EnvironmentId | null): string =>
      resolveEnvironmentBrowsePlatform({
        environmentId,
        primaryEnvironmentId,
        savedEnvironmentRuntimeById,
      }),
    [primaryEnvironmentId, savedEnvironmentRuntimeById],
  );
  const getEnvironmentBaseDirectory = useCallback(
    (environmentId: EnvironmentId | null): string => {
      const environmentSettings =
        environmentId && primaryEnvironmentId && environmentId === primaryEnvironmentId
          ? settings
          : environmentId
            ? savedEnvironmentRuntimeById[environmentId]?.serverConfig?.settings
            : null;
      return environmentSettings?.addProjectBaseDirectory?.trim() ?? "";
    },
    [primaryEnvironmentId, savedEnvironmentRuntimeById, settings],
  );
  const getAddProjectInitialQueryForEnvironment = useCallback(
    (environmentId: EnvironmentId | null): string => {
      const baseDirectory = getEnvironmentBaseDirectory(environmentId);
      if (baseDirectory.length === 0) {
        return defaultHomeBrowsePath(getEnvironmentPlatform(environmentId));
      }
      return ensureBrowseDirectoryPath(baseDirectory);
    },
    [getEnvironmentBaseDirectory, getEnvironmentPlatform],
  );
  const getDefaultNewProjectLocationForEnvironment = useCallback(
    (environmentId: EnvironmentId | null): string => {
      const envPlatform = getEnvironmentPlatform(environmentId);
      const baseDirectory = getEnvironmentBaseDirectory(environmentId);
      const projectRoots = environmentId
        ? projects
            .filter(
              (project) =>
                project.environmentId === environmentId && project.kind !== "general-chat",
            )
            .map((project) => project.cwd)
        : [];
      const inferred = inferDefaultProjectsBaseDirectory({
        baseDirectory,
        projectRoots,
        caseInsensitive: isCaseInsensitivePlatform(envPlatform),
      });
      return inferred ?? defaultHomeBrowsePath(envPlatform);
    },
    [getEnvironmentBaseDirectory, getEnvironmentPlatform, projects],
  );

  const cloneFlowEnvironmentId = addProjectCloneFlow?.environmentId ?? null;
  const existingRemoteRepositoryKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const project of projects) {
      if (cloneFlowEnvironmentId !== null && project.environmentId !== cloneFlowEnvironmentId) {
        continue;
      }
      const canonicalKey = project.repositoryIdentity?.canonicalKey?.trim().toLowerCase() ?? "";
      if (canonicalKey.length > 0) {
        keys.add(canonicalKey);
      }
      const remoteUrl = project.repositoryIdentity?.locator.remoteUrl;
      if (remoteUrl) {
        const remoteKey = normalizeGitRemoteUrl(remoteUrl);
        if (remoteKey.length > 0) {
          keys.add(remoteKey);
        }
      }
    }
    return keys;
  }, [cloneFlowEnvironmentId, projects]);

  // A relative path resolves against the open project's folder, and only on
  // that project's computer.
  const currentProjectEnvironmentId =
    activeThread?.environmentId ?? activeDraftThread?.environmentId ?? null;
  const currentProjectId = activeThread?.projectId ?? activeDraftThread?.projectId ?? null;
  const openProjectCwd =
    currentProjectId && currentProjectEnvironmentId
      ? (projects.find(
          (project) =>
            project.id === currentProjectId &&
            project.environmentId === currentProjectEnvironmentId,
        )?.cwd ?? null)
      : null;
  // Taken when the dialog opens, so a route change behind it (the desktop
  // menu's Back) cannot move where a relative path lands.
  const [relativeBase] = useState(() =>
    currentProjectEnvironmentId && openProjectCwd
      ? { environmentId: currentProjectEnvironmentId, cwd: openProjectCwd }
      : null,
  );
  const currentProjectCwdForBrowse =
    relativeBase && browseEnvironmentId === relativeBase.environmentId ? relativeBase.cwd : null;
  const relativePathNeedsActiveProject =
    isExplicitRelativeProjectPath(query.trim()) && currentProjectCwdForBrowse === null;
  const browseDirectoryPath = isBrowsing ? getBrowseDirectoryPath(query) : "";
  const browseFilterQuery =
    isBrowsing && !hasTrailingPathSeparator(query) ? getBrowseLeafPathSegment(query) : "";

  const fetchBrowseResult = useCallback(
    async (partialPath: string) => {
      if (!browseEnvironmentId) return null;
      const api = readEnvironmentApi(browseEnvironmentId);
      if (!api) return null;
      return api.filesystem.browse({
        partialPath,
        ...(currentProjectCwdForBrowse ? { cwd: currentProjectCwdForBrowse } : {}),
      });
    },
    [browseEnvironmentId, currentProjectCwdForBrowse],
  );

  const { data: browseResult, isPending: isBrowsePending } = useQuery({
    queryKey: [
      "filesystemBrowse",
      browseEnvironmentId,
      browseDirectoryPath,
      currentProjectCwdForBrowse,
    ],
    queryFn: () => fetchBrowseResult(browseDirectoryPath),
    retry: false,
    staleTime: BROWSE_STALE_TIME_MS,
    enabled:
      isBrowsing &&
      browseDirectoryPath.length > 0 &&
      browseEnvironmentId !== null &&
      !relativePathNeedsActiveProject,
  });
  const newProjectLocationBrowsePath = useMemo(() => {
    if (!isNewProjectFormStep || !addProjectCreateFlow) {
      return "";
    }
    const trimmedLocation = addProjectCreateFlow.location.trim();
    if (trimmedLocation.length === 0) {
      return "";
    }
    const candidate = ensureBrowseDirectoryPath(trimmedLocation);
    return isFilesystemBrowseQuery(candidate, browseEnvironmentPlatform) ? candidate : "";
  }, [addProjectCreateFlow, browseEnvironmentPlatform, isNewProjectFormStep]);
  const newProjectLocationNeedsActiveProject =
    isNewProjectFormStep &&
    addProjectCreateFlow !== null &&
    isExplicitRelativeProjectPath(addProjectCreateFlow.location.trim()) &&
    currentProjectCwdForBrowse === null;
  const { data: newProjectParentBrowseResult } = useQuery({
    queryKey: [
      "filesystemBrowse",
      browseEnvironmentId,
      newProjectLocationBrowsePath,
      currentProjectCwdForBrowse,
    ],
    queryFn: () => fetchBrowseResult(newProjectLocationBrowsePath),
    retry: false,
    staleTime: BROWSE_STALE_TIME_MS,
    enabled:
      isNewProjectFormStep &&
      newProjectLocationBrowsePath.length > 0 &&
      browseEnvironmentId !== null &&
      !newProjectLocationNeedsActiveProject,
  });
  const browseEntries = browseResult?.entries ?? EMPTY_BROWSE_ENTRIES;
  const {
    filteredEntries: filteredBrowseEntries,
    highlightedEntry: highlightedBrowseEntry,
    exactEntry: exactBrowseEntry,
  } = useMemo(
    () => filterBrowseEntries({ browseEntries, browseFilterQuery, highlightedItemValue }),
    [browseEntries, browseFilterQuery, highlightedItemValue],
  );
  const repositorySelectionProvider =
    addProjectCloneFlow?.step === "repository"
      ? remoteProjectSourceProvider(addProjectCloneFlow.source)
      : null;
  const isProviderRepositorySelectionStep = repositorySelectionProvider !== null;
  const repositorySelectionEnvironmentId =
    isProviderRepositorySelectionStep && addProjectCloneFlow
      ? addProjectCloneFlow.environmentId
      : null;
  const createFlowEnvironmentId =
    addProjectCreateFlow && !addProjectCreateFlow.pickingLocation
      ? addProjectCreateFlow.environmentId
      : null;
  const createFlowSupportsJujutsu = useConnectedComputerCapability(
    createFlowEnvironmentId,
    "vcsJujutsu",
  );
  const [createFlowTools, setCreateFlowTools] = useState({ jjInstalled: false, gitMissing: false });
  const createFlowJjAvailable = createFlowSupportsJujutsu && createFlowTools.jjInstalled;
  const createFlowGitMissing = createFlowTools.gitMissing;

  useEffect(() => {
    if (!createFlowEnvironmentId) return;
    const show = (discovery: SourceControlDiscoveryResult | null) => {
      const systems = discovery?.versionControlSystems ?? [];
      const gitMissing = systems.some((item) => item.kind === "git" && item.status === "missing");
      setCreateFlowTools({
        jjInstalled: systems.some(
          (item) => item.kind === "jj" && item.implemented && item.status === "available",
        ),
        gitMissing,
      });
      return gitMissing;
    };

    const cached = getSourceControlDiscoverySnapshot({
      environmentId: createFlowEnvironmentId,
    }).data;
    const gitWasMissing = show(cached);
    // Git may have been installed since it was last looked for.
    if (cached !== null && !gitWasMissing) return;
    let cancelled = false;
    void refreshSourceControlDiscovery({ environmentId: createFlowEnvironmentId }).then(
      (discovery) => {
        if (!cancelled && discovery !== null) show(discovery);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [createFlowEnvironmentId]);

  const supportsMultiHostBrowse = useConnectedComputerCapability(
    repositorySelectionEnvironmentId,
    "sourceControlMultiHostBrowse",
  );
  const canBrowseRepositoriesForProvider =
    repositorySelectionProvider !== null &&
    (supportsMultiHostBrowse || repositorySelectionProvider === "github");
  const availableRepositoryHosts = useMemo(() => {
    if (
      !repositorySelectionEnvironmentId ||
      !repositorySelectionProvider ||
      !supportsMultiHostBrowse
    ) {
      return [];
    }
    const discovery = getSourceControlDiscoverySnapshot({
      environmentId: repositorySelectionEnvironmentId,
    }).data;
    return authenticatedHostsForProvider(discovery, repositorySelectionProvider);
  }, [repositorySelectionEnvironmentId, repositorySelectionProvider, supportsMultiHostBrowse]);
  const activeRepositoryHost = useMemo(() => {
    if (!repositorySelectionProvider) {
      return null;
    }
    if (!supportsMultiHostBrowse) {
      return defaultSourceControlHost(repositorySelectionProvider);
    }
    const requested = normalizeAddProjectProviderHost(
      repositorySelectionProvider,
      addProjectCloneFlow?.step === "repository" ? addProjectCloneFlow.host : undefined,
    );
    if (requested !== null && availableRepositoryHosts.includes(requested)) {
      return requested;
    }
    return (
      availableRepositoryHosts[0] ??
      requested ??
      defaultSourceControlHost(repositorySelectionProvider)
    );
  }, [
    addProjectCloneFlow,
    availableRepositoryHosts,
    repositorySelectionProvider,
    supportsMultiHostBrowse,
  ]);
  const repositoryListHostArg = useMemo(() => {
    if (!supportsMultiHostBrowse || !repositorySelectionProvider || activeRepositoryHost === null) {
      return undefined;
    }
    const defaultHost = defaultSourceControlHost(repositorySelectionProvider);
    if (availableRepositoryHosts.length > 1 || activeRepositoryHost !== defaultHost) {
      return activeRepositoryHost;
    }
    return undefined;
  }, [
    activeRepositoryHost,
    availableRepositoryHosts.length,
    repositorySelectionProvider,
    supportsMultiHostBrowse,
  ]);
  const providerRepositoriesQuery = useQuery({
    queryKey: [
      "sourceControlRepositories",
      repositorySelectionEnvironmentId,
      repositorySelectionProvider,
      repositoryListHostArg ?? "default",
      REMOTE_REPOSITORY_LIST_LIMIT,
    ],
    queryFn: async () => {
      if (
        !repositorySelectionEnvironmentId ||
        !repositorySelectionProvider ||
        !canBrowseRepositoriesForProvider
      ) {
        return { repositories: [] };
      }
      const api = readEnvironmentApi(repositorySelectionEnvironmentId);
      if (!api) {
        return { repositories: [] };
      }
      return api.sourceControl.listRepositories({
        provider: repositorySelectionProvider,
        ...(repositoryListHostArg !== undefined ? { host: repositoryListHostArg } : {}),
        limit: REMOTE_REPOSITORY_LIST_LIMIT,
      });
    },
    staleTime: REMOTE_REPOSITORY_LIST_STALE_TIME_MS,
    enabled: repositorySelectionEnvironmentId !== null && canBrowseRepositoriesForProvider,
  });

  const prefetchBrowsePath = useCallback(
    (partialPath: string) => {
      void queryClient.prefetchQuery({
        queryKey: [
          "filesystemBrowse",
          browseEnvironmentId,
          partialPath,
          currentProjectCwdForBrowse,
        ],
        queryFn: () => fetchBrowseResult(partialPath),
        staleTime: BROWSE_STALE_TIME_MS,
      });
    },
    [browseEnvironmentId, currentProjectCwdForBrowse, fetchBrowseResult, queryClient],
  );

  // Prefetch the parent and the most likely next child so browse navigation
  // stays warm without scanning every child directory in large trees.
  useEffect(() => {
    if (!isBrowsing || filteredBrowseEntries.length === 0) return;

    if (canNavigateUp(query)) {
      prefetchBrowsePath(getBrowseParentPath(query)!);
    }

    const nextChild = highlightedBrowseEntry ?? exactBrowseEntry;
    if (nextChild) {
      prefetchBrowsePath(appendBrowsePathSegment(query, nextChild.name));
    }
  }, [
    exactBrowseEntry,
    filteredBrowseEntries.length,
    highlightedBrowseEntry,
    isBrowsing,
    prefetchBrowsePath,
    query,
  ]);

  const pushView = useCallback((view: AddProjectView): void => {
    setViewStack((previousViews) => [...previousViews, view]);
    setHighlightedItemValue(null);
    setQuery(view.initialQuery ?? "");
  }, []);

  function popView(): void {
    if (isCreateLocationBrowseStep) {
      setAddProjectCreateFlow((previous) =>
        previous ? { ...previous, pickingLocation: false } : null,
      );
      setHighlightedItemValue(null);
      setQuery("");
      return;
    }
    if (viewStack.length <= 1) {
      return;
    }
    setAddProjectCloneFlow(null);
    setAddProjectCreateFlow(null);
    setNewProjectSubmitError(null);
    setViewStack((previousViews) => previousViews.slice(0, -1));
    setHighlightedItemValue(null);
    setQuery("");
  }

  function handleQueryChange(nextQuery: string): void {
    setHighlightedItemValue(null);
    setQuery(nextQuery);
  }

  const startAddProjectCreate = useCallback(
    (environmentId: EnvironmentId): void => {
      setAddProjectCloneFlow(null);
      setNewProjectSubmitError(null);
      const location = getDefaultNewProjectLocationForEnvironment(environmentId);
      setAddProjectCreateFlow({
        environmentId,
        name: "",
        location,
        initializeGit: true,
        vcsKind: "git",
        pickingLocation: false,
      });
      setViewStack((previousViews) => [
        ...previousViews,
        {
          addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
          groups: [],
          environmentId,
        },
      ]);
      setHighlightedItemValue(null);
      setQuery("");
    },
    [getDefaultNewProjectLocationForEnvironment],
  );

  const startAddProjectBrowse = useCallback(
    (environmentId: EnvironmentId): void => {
      setAddProjectCloneFlow(null);
      setAddProjectCreateFlow(null);
      setNewProjectSubmitError(null);
      const initialQuery = getAddProjectInitialQueryForEnvironment(environmentId);
      setViewStack((previousViews) => [
        ...previousViews,
        {
          addonIcon: <FolderIcon className={ADDON_ICON_CLASS} />,
          groups: [],
          initialQuery,
          environmentId,
        },
      ]);
      setHighlightedItemValue(null);
      setQuery(initialQuery);
    },
    [getAddProjectInitialQueryForEnvironment],
  );

  const startAddProjectClone = useCallback(
    (environmentId: EnvironmentId, source: AddProjectRemoteSource): void => {
      setAddProjectCreateFlow(null);
      setNewProjectSubmitError(null);
      const provider = remoteProjectSourceProvider(source);
      const defaultHost = provider
        ? authenticatedHostsForProvider(
            getSourceControlDiscoverySnapshot({ environmentId }).data,
            provider,
          )[0]
        : undefined;
      setAddProjectCloneFlow({
        step: "repository",
        environmentId,
        source,
        ...(defaultHost !== undefined ? { host: defaultHost } : {}),
      });
      setViewStack((previousViews) => [
        ...previousViews,
        {
          addonIcon: remoteProjectSourceIcon(source, ADDON_ICON_CLASS),
          groups: [],
          initialQuery: "",
          environmentId,
        },
      ]);
      setHighlightedItemValue(null);
      setQuery("");
    },
    [],
  );

  const openSourceControlSettings = useCallback(
    (environmentId: EnvironmentId, place: PlaceId) => {
      closeDialog();
      void navigate({
        to: "/settings/source-control",
        search: { environment: environmentId },
        hash: nextPlaceArrivalHash(place),
      });
    },
    [closeDialog, navigate],
  );

  const buildAddProjectSourceGroups = useCallback(
    (
      environmentId: EnvironmentId,
      readinessBySource: AddProjectRemoteSourceReadiness,
    ): CommandPaletteView["groups"] => {
      const sourceItems: Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> = [
        {
          kind: "action",
          value: `action:add-project:${environmentId}:create`,
          searchTerms: ["new", "create", "blank", "empty", "folder", "project", "start"],
          title: "New project",
          description: "Create a new folder on disk",
          icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
          keepOpen: true,
          run: async () => {
            startAddProjectCreate(environmentId);
          },
        },
        {
          kind: "action",
          value: `action:add-project:${environmentId}:local`,
          searchTerms: ["local", "folder", "directory", "browse", "existing", "open"],
          title: "Local folder",
          description: "Open an existing folder on disk",
          icon: <FolderIcon className={ITEM_ICON_CLASS} />,
          keepOpen: true,
          run: async () => {
            startAddProjectBrowse(environmentId);
          },
        },
      ];

      const orderedSources: ReadonlyArray<AddProjectRemoteSource> = [
        "url",
        ...sortAddProjectProviderSources(readinessBySource),
      ];

      for (const source of orderedSources) {
        const label = remoteProjectSourceLabel(source);
        const title = source === "url" ? "Git URL" : `${label} repository`;
        const description =
          source === "url"
            ? "Clone from a remote URL"
            : `Clone ${label} ${remoteProjectSourcePathHint(source)}`;
        const readiness = readinessBySource[source];
        // Without Git no address can be cloned, whichever host it is on.
        const needsGit = !readinessBySource.url.ready;
        const disabledHint = readiness.hint;

        const titleTrailingContent = readiness.ready ? undefined : (
          <span className="ml-auto">
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    variant="outline"
                    size="xs"
                    className="h-5 rounded-[var(--app-radius-badge)] px-1.5 text-[10px] text-warning-foreground"
                    onClick={() => {
                      openSourceControlSettings(
                        environmentId,
                        needsGit ? "sourceControl.versionControl" : "sourceControl.providers",
                      );
                    }}
                  >
                    Set up
                  </Button>
                }
              />
              <TooltipPopup align="end" side="left">
                {disabledHint ?? "Set it up in Settings, under Source Control."}
              </TooltipPopup>
            </Tooltip>
          </span>
        );

        const extraSearchTerms = source === "gitea" ? ["gitea", "forgejo", "codeberg"] : [];

        if (!readiness.ready) {
          sourceItems.push({
            kind: "action",
            value: `action:add-project:${environmentId}:${source}:not-ready`,
            searchTerms: [
              "clone",
              "remote",
              "repository",
              "repo",
              "git",
              label,
              ...extraSearchTerms,
              "set up",
            ],
            title,
            description,
            disabled: true,
            icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
            ...(titleTrailingContent ? { titleTrailingContent } : {}),
            run: async () => {},
          });
          continue;
        }

        sourceItems.push({
          kind: "action",
          value: `action:add-project:${environmentId}:${source}`,
          searchTerms: ["clone", "remote", "repository", "repo", "git", label, ...extraSearchTerms],
          title,
          description,
          icon: remoteProjectSourceIcon(source, ITEM_ICON_CLASS),
          ...(titleTrailingContent ? { titleTrailingContent } : {}),
          keepOpen: true,
          run: async () => {
            startAddProjectClone(environmentId, source);
          },
        });
      }

      return [{ value: `sources:${environmentId}`, label: "Sources", items: sourceItems }];
    },
    [openSourceControlSettings, startAddProjectBrowse, startAddProjectClone, startAddProjectCreate],
  );

  const startAddProjectSourceSelection = useCallback(
    (environmentId: EnvironmentId): void => {
      setAddProjectCloneFlow(null);
      const target = { environmentId };
      const initialDiscovery = getSourceControlDiscoverySnapshot(target).data;
      const initialReadiness = buildAddProjectRemoteSourceReadiness(initialDiscovery);
      setViewStack((previousViews) => [
        ...previousViews,
        {
          addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
          groups: buildAddProjectSourceGroups(environmentId, initialReadiness),
          environmentId,
        },
      ]);
      setHighlightedItemValue(null);
      setQuery("");

      // A tool may have been installed or signed in from a terminal since it was
      // last looked for.
      if (Object.values(initialReadiness).every((source) => source.ready)) {
        return;
      }

      void refreshSourceControlDiscovery(target).then((discovery) => {
        if (!discovery) {
          return;
        }
        setViewStack((previousViews) => {
          const currentTopView = previousViews.at(-1);
          if (currentTopView?.groups[0]?.value !== `sources:${environmentId}`) {
            return previousViews;
          }
          return [
            ...previousViews.slice(0, -1),
            {
              ...currentTopView,
              groups: buildAddProjectSourceGroups(
                environmentId,
                buildAddProjectRemoteSourceReadiness(discovery),
              ),
            },
          ];
        });
      });
    },
    [buildAddProjectSourceGroups],
  );

  // The first step, once the computer list is in: straight to browsing for a
  // path from the palette, the sources for a computer the caller chose or the
  // only one there is, or the list of computers. Computers arrive a beat after
  // the app can open this dialog, so it waits for them instead of dead-ending
  // on an empty list. A hosted page knows at once that none is coming and
  // shows the pairing guidance instead.
  const [savedComputersLoaded, setSavedComputersLoaded] = useState(
    hasSavedEnvironmentRegistryHydrated,
  );
  useEffect(() => {
    if (savedComputersLoaded) return;
    let cancelled = false;
    const markLoaded = () => {
      if (!cancelled) setSavedComputersLoaded(true);
    };
    void waitForSavedEnvironmentRegistryHydration().then(markLoaded, markLoaded);
    return () => {
      cancelled = true;
    };
  }, [savedComputersLoaded]);
  const startedRef = useRef(false);
  useLayoutEffect(() => {
    if (startedRef.current || !savedComputersLoaded) {
      return;
    }
    if (addProjectEnvironmentOptions.length === 0 && !isHostedStaticApp()) {
      return;
    }
    startedRef.current = true;

    const lockedEnvironmentId = session.selection?.environmentId ?? null;
    const openForEnvironment = (environmentId: EnvironmentId) => {
      if (session.initialStep === "create") {
        startAddProjectCreate(environmentId);
      } else {
        startAddProjectSourceSelection(environmentId);
      }
    };
    if (session.initialPath !== null && defaultAddProjectEnvironmentId) {
      pushView({
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: [],
        initialQuery: session.initialPath,
        environmentId: lockedEnvironmentId,
      });
      return;
    }
    if (lockedEnvironmentId) {
      openForEnvironment(lockedEnvironmentId);
      return;
    }
    if (addProjectEnvironmentOptions.length > 1) {
      pushView({
        addonIcon: <FolderPlusIcon className={ADDON_ICON_CLASS} />,
        groups: [
          {
            value: "environments",
            label: "Environments",
            items: addProjectEnvironmentOptions.map((option) => ({
              kind: "action",
              value: `action:add-project:environment:${option.environmentId}`,
              searchTerms: [
                option.label,
                option.environmentId,
                option.isPrimary ? "this device" : "",
              ],
              title: option.label,
              description: option.isPrimary ? "This device" : option.environmentId,
              icon: <FolderPlusIcon className={ITEM_ICON_CLASS} />,
              keepOpen: true,
              run: async () => {
                openForEnvironment(option.environmentId);
              },
            })),
          },
        ],
        environmentId: null,
      });
      return;
    }
    if (defaultAddProjectEnvironmentId) {
      openForEnvironment(defaultAddProjectEnvironmentId);
      return;
    }

    const guidance = resolveAddProjectUnavailableGuidance({ isHostedStatic: isHostedStaticApp() });
    const guidanceAction = guidance.action;
    closeDialog();
    toastManager.add(
      stackedThreadToast({
        type: guidance.type,
        title: guidance.title,
        description: guidance.description,
        ...(guidanceAction
          ? {
              actionProps: {
                children: guidanceAction.label,
                onClick: () => {
                  void navigate({ to: guidanceAction.to });
                },
              },
              actionVariant: "outline" as const,
            }
          : {}),
      }),
    );
  }, [
    addProjectEnvironmentOptions,
    closeDialog,
    defaultAddProjectEnvironmentId,
    navigate,
    pushView,
    savedComputersLoaded,
    session,
    startAddProjectCreate,
    startAddProjectSourceSelection,
  ]);

  // Opens a project: its latest thread, or a new one. Read when it runs, so
  // the button on a late "Added" notice still finds the newest thread.
  const openProject = useCallback(
    async (projectRef: ScopedProjectRef): Promise<void> => {
      const latestThread = getLatestThreadForProject(
        selectSidebarThreadsAcrossEnvironments(useStore.getState()).filter(
          (thread) => thread.environmentId === projectRef.environmentId,
        ),
        projectRef.projectId,
      );
      if (latestThread) {
        await navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(
            scopeThreadRef(latestThread.environmentId, latestThread.id),
          ),
        });
        return;
      }
      await handleNewThread(projectRef).catch(() => undefined);
    },
    [handleNewThread, navigate],
  );

  const handleAddProject = useCallback(
    async (
      rawCwd: string,
      options?: {
        readonly initializeGit?: boolean;
        readonly vcsKind?: "git" | "jj";
        readonly title?: string;
        readonly onInlineError?: (message: string) => void;
      },
    ) => {
      if (!browseEnvironmentId) return;
      const api = readEnvironmentApi(browseEnvironmentId);
      if (!api) return;

      const reportFailure = (reason: string, error?: unknown) => {
        if (options?.onInlineError) {
          options.onInlineError(reason);
          return;
        }
        toastManager.add(
          failureNotice({
            title: "Couldn't add the project",
            ...(error !== undefined ? { error } : { reason }),
            data: { closesWithDialog: true },
          }),
        );
      };

      if (isUnsupportedWindowsProjectPath(rawCwd.trim(), browseEnvironmentPlatform)) {
        reportFailure("Windows-style paths are only supported on Windows.");
        return;
      }

      if (isExplicitRelativeProjectPath(rawCwd.trim()) && !currentProjectCwdForBrowse) {
        reportFailure("Relative paths require an active project.");
        return;
      }

      const cwd = resolveProjectPathForDispatch(rawCwd, currentProjectCwdForBrowse);
      if (cwd.length === 0) return;

      const existing = findProjectByPath(
        projects.filter((project) => project.environmentId === browseEnvironmentId),
        cwd,
      );
      if (existing) {
        const existingRef = scopeProjectRef(existing.environmentId, existing.id);
        await finishAddProject({
          session,
          projectRef: existingRef,
          projectTitle: existing.name,
          openProject: () => openProject(existingRef),
          announce: (open) => announceProjectAdded(existing.name, open),
        });
        return;
      }

      try {
        const projectId = newProjectId();
        const title = options?.title?.trim() || inferProjectTitleFromPath(cwd);
        await api.orchestration.dispatchCommand({
          type: "project.create",
          commandId: newCommandId(),
          projectId,
          title,
          workspaceRoot: cwd,
          createWorkspaceRootIfMissing: true,
          ...(options?.initializeGit
            ? {
                initializeGit: true,
                ...(options.vcsKind === "jj" ? { vcsKind: "jj" as const } : {}),
              }
            : {}),
          // Keep newly added projects on the provider's live default until
          // the user explicitly chooses a project/thread model.
          defaultModelSelection: null,
          createdAt: new Date().toISOString(),
        });
        const createdProjectRef = scopeProjectRef(browseEnvironmentId, projectId);
        // A repository added with worktrees already in it lays them out for
        // picking on the screen that opens next (worktree pickup).
        useWorktreePickupStore.getState().offer(scopedProjectKey(createdProjectRef));
        // Let the created project reach the store first so the draft is keyed
        // to the project's real identity. If it does not arrive in time the
        // draft is adopted (re-keyed) on the next new-thread call instead.
        const createdProject = await waitForProjectInStore(createdProjectRef);
        // Verify and refresh VCS status when initialization was requested:
        // handles older Fleet servers that ignore `initializeGit` / `vcsKind`
        // and surfaces a clear warning if init failed.
        if (options?.initializeGit && createdProject) {
          const requestedVcsKind = options.vcsKind ?? "git";
          const vcsLabel = requestedVcsKind === "jj" ? "Jujutsu" : "Git";
          const status = await api.vcs
            .refreshLocalStatus({ cwd: createdProject.cwd })
            .catch(() => null);
          if (status?.gitMissing) {
            toastManager.add(
              stackedThreadToast({
                type: "warning",
                title: `Created ${title} without ${vcsLabel}`,
                description:
                  "Git isn't installed on this computer. The project works without it, and you can add Git later.",
              }),
            );
          } else if (status?.isRepo === false) {
            try {
              await api.vcs.init({
                cwd: createdProject.cwd,
                ...(requestedVcsKind === "jj" ? { kind: "jj" } : {}),
              });
            } catch (gitInitError) {
              toastManager.add(
                stackedThreadToast({
                  type: "warning",
                  title: `Created ${title}, but couldn't initialize ${vcsLabel}`,
                  description: vcsInitFailureReason(gitInitError) ?? errorMessage(gitInitError),
                }),
              );
            }
          }
        }
        await finishAddProject({
          session,
          projectRef: createdProjectRef,
          projectTitle: title,
          openProject: () => openProject(createdProjectRef),
          announce: (open) => announceProjectAdded(title, open),
        });
      } catch (error) {
        reportFailure(errorMessage(error), error);
      }
    },
    [
      browseEnvironmentId,
      browseEnvironmentPlatform,
      currentProjectCwdForBrowse,
      openProject,
      projects,
      session,
    ],
  );

  const resolveCloneUrlForRepository = useCallback(
    (
      environmentId: EnvironmentId,
      repository: SourceControlRepositoryInfo,
      host?: string | null,
    ): string => {
      const configuredProtocol =
        primaryEnvironmentId !== null && environmentId === primaryEnvironmentId
          ? settings.sourceControlRemoteProtocol
          : (savedEnvironmentRuntimeById[environmentId]?.serverConfig?.settings
              .sourceControlRemoteProtocol ?? "auto");
      const discovered = getSourceControlDiscoverySnapshot({
        environmentId,
      }).data?.sourceControlProviders.find((item) => item.kind === repository.provider);
      const normalizedHost = normalizeAddProjectProviderHost(repository.provider, host);
      const hostAccountProtocol =
        normalizedHost !== null
          ? ((discovered?.auth.accounts ?? []).find(
              (account) =>
                normalizeAddProjectProviderHost(repository.provider, account.host) ===
                normalizedHost,
            )?.preferredProtocol ?? null)
          : null;
      const effectiveProtocol = resolveRemoteCloneProtocol({
        configuredProtocol,
        providerPreferredProtocol:
          hostAccountProtocol ?? discovered?.auth.preferredProtocol ?? null,
        fallbackProtocol: "https",
      });
      return effectiveProtocol === "https" ? repository.url : repository.sshUrl;
    },
    [primaryEnvironmentId, savedEnvironmentRuntimeById, settings.sourceControlRemoteProtocol],
  );

  const continueAddProjectCloneFlowWithRepository = useCallback(
    (
      flow: Extract<AddProjectCloneFlow, { readonly step: "repository" }>,
      input: {
        readonly repositoryInput: string;
        readonly repository: SourceControlRepositoryInfo | null;
        readonly remoteUrl: string;
        readonly host?: string;
      },
    ): void => {
      const destinationPath = getAddProjectInitialQueryForEnvironment(flow.environmentId);
      const nextHost = input.host ?? flow.host;
      setAddProjectCloneFlow({
        step: "confirm",
        environmentId: flow.environmentId,
        source: flow.source,
        ...(nextHost !== undefined ? { host: nextHost } : {}),
        repositoryInput: input.repositoryInput,
        repository: input.repository,
        remoteUrl: input.remoteUrl,
      });
      setHighlightedItemValue(null);
      setQuery(destinationPath);
      setBrowseGeneration((generation) => generation + 1);
    },
    [getAddProjectInitialQueryForEnvironment],
  );

  async function submitAddProjectCloneFlow(destinationPathInput?: string): Promise<void> {
    if (!addProjectCloneFlow) {
      return;
    }

    const api = readEnvironmentApi(addProjectCloneFlow.environmentId);
    if (!api) {
      addComputerNotConnectedNotice({
        environmentId: addProjectCloneFlow.environmentId,
        failure: "Couldn't clone the project",
      });
      return;
    }

    if (addProjectCloneFlow.step === "repository") {
      const rawRepository = query.trim();
      if (rawRepository.length === 0 || isRemoteProjectLookingUp) {
        return;
      }

      const provider = remoteProjectSourceProvider(addProjectCloneFlow.source);
      if (!provider) {
        continueAddProjectCloneFlowWithRepository(addProjectCloneFlow, {
          repositoryInput: rawRepository,
          repository: null,
          remoteUrl: rawRepository,
        });
        return;
      }

      if (provider === "gitea") {
        const segments = rawRepository.split("/");
        const validSlug =
          !rawRepository.includes("://") &&
          !/\s/.test(rawRepository) &&
          segments.length === 2 &&
          segments.every(
            (segment) =>
              segment.length > 0 && segment !== "." && segment !== ".." && !segment.startsWith("-"),
          );
        if (!validSlug) {
          toastManager.add(
            failureNotice({
              title: "Couldn't look up the repository",
              reason: "Enter a Gitea / Forgejo repository as owner/repo.",
              data: { closesWithDialog: true },
            }),
          );
          return;
        }
      }

      setIsRemoteProjectLookingUp(true);
      try {
        const lookupHost = repositoryListHostArg;
        const repository = await api.sourceControl.lookupRepository({
          provider,
          repository: rawRepository,
          ...(lookupHost !== undefined ? { host: lookupHost } : {}),
        });
        if (cloneFlowRef.current !== addProjectCloneFlow) {
          return;
        }
        continueAddProjectCloneFlowWithRepository(addProjectCloneFlow, {
          repositoryInput: rawRepository,
          repository,
          ...(lookupHost !== undefined ? { host: lookupHost } : {}),
          remoteUrl: resolveCloneUrlForRepository(
            addProjectCloneFlow.environmentId,
            repository,
            activeRepositoryHost,
          ),
        });
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: "Couldn't find the repository",
            reason: errorMessage(error),
            data: { closesWithDialog: true },
          }),
        );
      } finally {
        setIsRemoteProjectLookingUp(false);
      }
      return;
    }

    const rawDestination = (destinationPathInput ?? query).trim();
    if (rawDestination.length === 0 || isRemoteProjectCloning) {
      return;
    }

    if (isUnsupportedWindowsProjectPath(rawDestination, browseEnvironmentPlatform)) {
      toastManager.add(
        failureNotice({
          title: "Couldn't clone the project",
          reason: "Windows-style paths are only supported on Windows.",
          data: { closesWithDialog: true },
        }),
      );
      return;
    }

    if (isExplicitRelativeProjectPath(rawDestination) && !currentProjectCwdForBrowse) {
      toastManager.add(
        failureNotice({
          title: "Couldn't clone the project",
          reason: "Relative paths require an active project.",
          data: { closesWithDialog: true },
        }),
      );
      return;
    }

    const cloneDirectoryName = getAddProjectCloneDirectoryName(addProjectCloneFlow);
    const destinationPath = resolveCloneDestinationPathForDispatch({
      destinationPath: rawDestination,
      repositoryDirectoryName: cloneDirectoryName,
      cwd: currentProjectCwdForBrowse,
    });
    if (destinationPath.length === 0) {
      return;
    }

    // A new try replaces what the last one said.
    if (cloneFailureNoticeRef.current !== null) {
      toastManager.close(cloneFailureNoticeRef.current);
      cloneFailureNoticeRef.current = null;
    }
    const abort = new AbortController();
    cloneAbortRef.current = abort;
    setIsRemoteProjectCloning(true);
    try {
      const provider = remoteProjectSourceProvider(addProjectCloneFlow.source);
      // As a mutation, so the new folder reads as busy until the clone lands.
      const result = await runGitMutation(
        queryClient,
        gitCloneRepositoryMutationOptions({ environmentId: addProjectCloneFlow.environmentId }),
        {
          remoteUrl: addProjectCloneFlow.remoteUrl,
          destinationPath,
          ...(provider ? { provider } : {}),
          ...(addProjectCloneFlow.host ? { host: addProjectCloneFlow.host } : {}),
          signal: abort.signal,
        },
      );
      // This session's handler: the clone's result belongs to the session
      // that started it, even if the dialog closed or reopened meanwhile.
      await handleAddProject(result.cwd);
    } catch (error) {
      if (abort.signal.aborted) return;
      cloneFailureNoticeRef.current = toastManager.add(
        failureNotice({
          title: "Couldn't clone the project",
          reason: errorMessage(error),
          data: { closesWithDialog: true },
        }),
      );
    } finally {
      cloneAbortRef.current = null;
      setIsRemoteProjectCloning(false);
    }
  }

  function browseTo(name: string): void {
    const nextQuery = appendBrowsePathSegment(query, name);
    setHighlightedItemValue(null);
    setQuery(nextQuery);
    setBrowseGeneration((generation) => generation + 1);
  }

  function browseUp(): void {
    const parentPath = getBrowseParentPath(query);
    if (parentPath === null) {
      return;
    }

    setHighlightedItemValue(null);
    setQuery(parentPath);
    setBrowseGeneration((generation) => generation + 1);
  }

  // Resolve the add-project path from browse data when available. When the
  // query has a trailing separator (e.g. "~/projects/foo/"), parentPath is the
  // directory itself. Otherwise the user typed a partial leaf name, so we need
  // the exact browse entry's fullPath or fall back to the raw query.
  const resolvedAddProjectPath = hasTrailingPathSeparator(query)
    ? (browseResult?.parentPath ?? query.trim())
    : (exactBrowseEntry?.fullPath ?? query.trim());

  const canBrowseUp =
    isBrowsing && !relativePathNeedsActiveProject && canNavigateUp(browseDirectoryPath);

  const browseGroups = buildBrowseGroups({
    browseEntries: filteredBrowseEntries,
    browseQuery: query,
    canBrowseUp,
    upIcon: <CornerLeftUpIcon className={ITEM_ICON_CLASS} />,
    directoryIcon: <FolderIcon className={ITEM_ICON_CLASS} />,
    browseUp,
    browseTo,
  });
  const cloneDestinationBrowseGroups = useMemo(
    () =>
      browseGroups.map((group) =>
        group.value === "directories" ? { ...group, label: "Select where to clone" } : group,
      ),
    [browseGroups],
  );
  const providerRepositorySuggestionGroups = useMemo<CommandPaletteView["groups"]>(() => {
    if (
      !isProviderRepositorySelectionStep ||
      !repositorySelectionProvider ||
      addProjectCloneFlow?.step !== "repository"
    ) {
      return [];
    }

    const sourceLabel = remoteProjectSourceLabel(repositorySelectionProvider);
    const repositories = providerRepositoriesQuery.data?.repositories ?? [];
    const items: CommandPaletteActionItem[] = repositories
      .filter((repository) =>
        sourceControlRepositoryComparisonKeys(repository).every(
          (key) => !existingRemoteRepositoryKeys.has(key),
        ),
      )
      .map((repository) => ({
        kind: "action",
        value: `remote-repository:${repository.provider}:${repository.nameWithOwner}`,
        searchTerms: [
          repository.nameWithOwner,
          repository.url,
          repository.sshUrl,
          repository.provider,
          ...(activeRepositoryHost ? [activeRepositoryHost] : []),
        ],
        title: repository.nameWithOwner,
        description: repository.url,
        icon: remoteProjectSourceIcon(repositorySelectionProvider, ITEM_ICON_CLASS),
        keepOpen: true,
        run: async () => {
          if (addProjectCloneFlow?.step !== "repository") {
            return;
          }
          continueAddProjectCloneFlowWithRepository(addProjectCloneFlow, {
            repositoryInput: repository.nameWithOwner,
            repository,
            ...(repositoryListHostArg !== undefined ? { host: repositoryListHostArg } : {}),
            remoteUrl: resolveCloneUrlForRepository(
              addProjectCloneFlow.environmentId,
              repository,
              activeRepositoryHost,
            ),
          });
        },
      }));

    const groupLabel =
      availableRepositoryHosts.length > 1 && activeRepositoryHost
        ? `${sourceLabel} repositories (${activeRepositoryHost})`
        : `${sourceLabel} repositories`;

    return items.length > 0
      ? [{ value: `${repositorySelectionProvider}-repositories`, label: groupLabel, items }]
      : [];
  }, [
    activeRepositoryHost,
    addProjectCloneFlow,
    availableRepositoryHosts.length,
    continueAddProjectCloneFlowWithRepository,
    existingRemoteRepositoryKeys,
    isProviderRepositorySelectionStep,
    providerRepositoriesQuery.data?.repositories,
    repositoryListHostArg,
    repositorySelectionProvider,
    resolveCloneUrlForRepository,
  ]);
  const filteredProviderRepositorySuggestionGroups = useMemo(
    () =>
      filterCommandPaletteGroups({
        activeGroups: providerRepositorySuggestionGroups,
        query: deferredQuery,
        isInSubmenu: true,
        projectSearchItems: [],
        threadSearchItems: [],
      }),
    [deferredQuery, providerRepositorySuggestionGroups],
  );
  const filteredViewGroups = useMemo(
    () =>
      filterCommandPaletteGroups({
        activeGroups: currentView?.groups ?? [],
        query: deferredQuery,
        isInSubmenu: true,
        projectSearchItems: [],
        threadSearchItems: [],
      }),
    [currentView?.groups, deferredQuery],
  );

  const remoteProjectContext = useMemo(() => {
    if (addProjectCloneFlow?.step !== "confirm") {
      return null;
    }

    const title =
      addProjectCloneFlow.repository?.nameWithOwner ?? addProjectCloneFlow.repositoryInput;
    return {
      title,
      // A repository entered by its address has no other name to show.
      address: addProjectCloneFlow.remoteUrl === title ? null : addProjectCloneFlow.remoteUrl,
      icon: remoteProjectSourceIcon(addProjectCloneFlow.source, ITEM_ICON_CLASS),
    };
  }, [addProjectCloneFlow]);

  const createLocationBrowseGroups = useMemo(
    () =>
      browseGroups.map((group) =>
        group.value === "directories" ? { ...group, label: "Choose where to create" } : group,
      ),
    [browseGroups],
  );
  const isLocalFolderBrowseView =
    !isRemoteProjectCloneFlow && !addProjectCreateFlow && currentView?.initialQuery !== undefined;
  const bareFolderBaseLocation = useMemo(() => {
    if (
      !isLocalFolderBrowseView ||
      isBrowsing ||
      query.trim().length === 0 ||
      !browseEnvironmentId
    ) {
      return "";
    }
    return getDefaultNewProjectLocationForEnvironment(browseEnvironmentId);
  }, [
    browseEnvironmentId,
    getDefaultNewProjectLocationForEnvironment,
    isBrowsing,
    isLocalFolderBrowseView,
    query,
  ]);
  const bareFolderParentBrowsePath =
    bareFolderBaseLocation.length > 0 ? ensureBrowseDirectoryPath(bareFolderBaseLocation) : "";
  const { data: bareFolderParentBrowseResult } = useQuery({
    queryKey: [
      "filesystemBrowse",
      browseEnvironmentId,
      bareFolderParentBrowsePath,
      currentProjectCwdForBrowse,
    ],
    queryFn: () => fetchBrowseResult(bareFolderParentBrowsePath),
    retry: false,
    staleTime: BROWSE_STALE_TIME_MS,
    enabled:
      bareFolderParentBrowsePath.length > 0 &&
      browseEnvironmentId !== null &&
      isFilesystemBrowseQuery(bareFolderParentBrowsePath, browseEnvironmentPlatform),
  });
  const bareFolderActionGroups = useMemo<CommandPaletteView["groups"]>(() => {
    const trimmed = query.trim();
    if (!isLocalFolderBrowseView || isBrowsing || trimmed.length === 0 || !browseEnvironmentId) {
      return [];
    }
    if (validateNewProjectFolderName(trimmed, browseEnvironmentPlatform) !== null) {
      return [];
    }
    const resolvedParent = bareFolderParentBrowseResult?.parentPath ?? bareFolderBaseLocation;
    const caseInsensitive = isCaseInsensitivePlatform(browseEnvironmentPlatform);
    const normalizedName = caseInsensitive ? trimmed.toLowerCase() : trimmed;
    const existingEntry =
      bareFolderParentBrowseResult?.entries.find((entry) =>
        caseInsensitive
          ? entry.name.toLowerCase() === normalizedName
          : entry.name === normalizedName,
      ) ?? null;
    const targetPath =
      existingEntry?.fullPath ??
      joinProjectPath(resolvedParent, trimmed, browseEnvironmentPlatform);
    const existingProject = findProjectByPath(
      projects.filter((project) => project.environmentId === browseEnvironmentId),
      resolveProjectPathForDispatch(targetPath, currentProjectCwdForBrowse),
    );
    const title = existingProject
      ? `Open "${existingProject.name}"`
      : existingEntry
        ? `Open "${existingEntry.name}"`
        : `Create and add "${trimmed}"`;
    return [
      {
        value: "bare-folder-create",
        label: existingEntry || existingProject ? "Open folder" : "Create folder",
        items: [
          {
            kind: "action",
            value: `bare-folder:${targetPath}`,
            searchTerms: [trimmed, targetPath],
            title,
            description: shortenHomePath(targetPath),
            icon:
              existingEntry || existingProject ? (
                <FolderIcon className={ITEM_ICON_CLASS} />
              ) : (
                <FolderPlusIcon className={ITEM_ICON_CLASS} />
              ),
            keepOpen: true,
            run: async () => {
              await handleAddProject(targetPath, {
                initializeGit: existingEntry === null && existingProject === undefined,
                title: existingEntry?.name ?? trimmed,
              });
            },
          },
        ],
      },
    ];
  }, [
    bareFolderBaseLocation,
    bareFolderParentBrowseResult,
    browseEnvironmentId,
    browseEnvironmentPlatform,
    currentProjectCwdForBrowse,
    handleAddProject,
    isBrowsing,
    isLocalFolderBrowseView,
    projects,
    query,
  ]);

  let displayedGroups: CommandPaletteView["groups"] = filteredViewGroups;
  if (addProjectCloneFlow?.step === "repository") {
    displayedGroups = isProviderRepositorySelectionStep
      ? filteredProviderRepositorySuggestionGroups
      : [];
  } else if (addProjectCloneFlow?.step === "confirm") {
    displayedGroups = relativePathNeedsActiveProject ? [] : cloneDestinationBrowseGroups;
  } else if (isCreateLocationBrowseStep) {
    displayedGroups = relativePathNeedsActiveProject ? [] : createLocationBrowseGroups;
  } else if (isBrowsing) {
    displayedGroups = relativePathNeedsActiveProject ? [] : browseGroups;
  } else if (bareFolderActionGroups.length > 0) {
    displayedGroups = bareFolderActionGroups;
  }

  const inputPlaceholder =
    remoteProjectInputPlaceholder(addProjectCloneFlow) ??
    currentView?.inputPlaceholder ??
    (isBrowsing || currentView?.initialQuery || isCreateLocationBrowseStep
      ? ADD_PROJECT_PATH_PLACEHOLDER
      : "Search...");
  const commandResultsLoading =
    viewStack.length === 0 ||
    (isProviderRepositorySelectionStep && providerRepositoriesQuery.isPending);
  const hasHighlightedBrowseItem = highlightedItemValue?.startsWith("browse:") ?? false;
  const hasHighlightedRemoteRepositoryItem =
    highlightedItemValue?.startsWith("remote-repository:") ?? false;
  const canSubmitBrowsePath = isBrowsing && !relativePathNeedsActiveProject;
  const willCreateProjectPath =
    canSubmitBrowsePath &&
    !isBrowsePending &&
    query.trim().length > 0 &&
    !hasHighlightedBrowseItem &&
    (hasTrailingPathSeparator(query) ? !browseResult : exactBrowseEntry === null);
  const useMetaForMod = isMacPlatform(navigator.platform);
  const submitModifierLabel = useMetaForMod ? "⌘" : "Ctrl";
  const isCloneDestinationStep = addProjectCloneFlow?.step === "confirm";
  const submitActionLabel = isCreateLocationBrowseStep
    ? "Use folder"
    : isCloneDestinationStep
      ? willCreateProjectPath
        ? "Create & Clone"
        : "Clone"
      : willCreateProjectPath
        ? "Create & Add"
        : "Add";
  const addShortcutLabel = hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter";
  const remoteProjectButtonLabel = addProjectCloneFlow
    ? addProjectCloneFlow.source === "url"
      ? "Continue"
      : "Lookup"
    : null;
  const isRemoteProjectPending = isRemoteProjectLookingUp || isRemoteProjectCloning;
  const canSubmitRemoteProjectFlow =
    addProjectCloneFlow?.step === "repository" &&
    query.trim().length > 0 &&
    !isRemoteProjectPending;
  const remoteProjectRepositoryEmptyStateMessage =
    addProjectCloneFlow?.step === "repository"
      ? addProjectCloneFlow.source === "url"
        ? "Enter a Git clone URL and press Enter to continue."
        : isProviderRepositorySelectionStep && repositorySelectionProvider
          ? (() => {
              const label = remoteProjectSourceLabel(repositorySelectionProvider);
              const pathHint = remoteProjectSourcePathHint(repositorySelectionProvider);
              if (providerRepositoriesQuery.isPending) {
                return `Loading ${label} repositories...`;
              }
              if (providerRepositoriesQuery.isError) {
                return `Could not load ${label} repositories. Enter ${pathHint} and press Enter to look it up.`;
              }
              if (query.trim().length > 0) {
                return `No matching ${label} repositories. Press Enter to look up ${pathHint}.`;
              }
              return `No unadded ${label} repositories found. Enter ${pathHint} and press Enter to look it up.`;
            })()
          : "Enter a repository path and press Enter to look it up."
      : null;
  const canUseDesktopFileManager =
    browseEnvironmentId !== null &&
    primaryEnvironmentId !== null &&
    browseEnvironmentId === primaryEnvironmentId &&
    typeof window !== "undefined" &&
    window.desktopBridge !== undefined;
  // Only the desktop app offers its folder picker, and only for the primary
  // computer, so the shared file manager name (that computer's) is this one's.
  const canOpenProjectFromFileManager = isBrowsing && canUseDesktopFileManager;
  const fileManagerInitialPath = useMemo(() => {
    if (!canUseDesktopFileManager) {
      return undefined;
    }

    if (isNewProjectFormStep && addProjectCreateFlow) {
      const trimmedLocation = addProjectCreateFlow.location.trim();
      if (trimmedLocation.length === 0) {
        return undefined;
      }
      const initialPath = newProjectParentBrowseResult?.parentPath ?? trimmedLocation;
      const resolvedPath = resolveProjectPathForDispatch(initialPath, currentProjectCwdForBrowse);
      return resolvedPath.length > 0 ? resolvedPath : undefined;
    }

    if (!canOpenProjectFromFileManager) {
      return undefined;
    }

    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0) {
      return undefined;
    }

    const initialPath = hasTrailingPathSeparator(query)
      ? (browseResult?.parentPath ?? trimmedQuery)
      : browseDirectoryPath || trimmedQuery;

    const resolvedPath = resolveProjectPathForDispatch(initialPath, currentProjectCwdForBrowse);
    return resolvedPath.length > 0 ? resolvedPath : undefined;
  }, [
    addProjectCreateFlow,
    browseDirectoryPath,
    browseResult?.parentPath,
    canOpenProjectFromFileManager,
    canUseDesktopFileManager,
    currentProjectCwdForBrowse,
    isNewProjectFormStep,
    newProjectParentBrowseResult?.parentPath,
    query,
  ]);

  const newProjectValidationError = useMemo(() => {
    if (!isNewProjectFormStep || !addProjectCreateFlow) {
      return null;
    }
    const nameError = validateNewProjectFolderName(
      addProjectCreateFlow.name,
      browseEnvironmentPlatform,
    );
    if (nameError !== null) {
      return nameError;
    }
    const trimmedLocation = addProjectCreateFlow.location.trim();
    if (
      trimmedLocation.length > 0 &&
      isUnsupportedWindowsProjectPath(trimmedLocation, browseEnvironmentPlatform)
    ) {
      return "Windows-style paths are only supported on Windows.";
    }
    if (newProjectLocationNeedsActiveProject) {
      return "Relative paths require an active project.";
    }
    return null;
  }, [
    addProjectCreateFlow,
    browseEnvironmentPlatform,
    isNewProjectFormStep,
    newProjectLocationNeedsActiveProject,
  ]);

  const newProjectExistingFolderEntry = useMemo(() => {
    if (!isNewProjectFormStep || !addProjectCreateFlow) {
      return null;
    }
    const trimmedName = addProjectCreateFlow.name.trim();
    if (trimmedName.length === 0 || !newProjectParentBrowseResult) {
      return null;
    }
    const caseInsensitive = isCaseInsensitivePlatform(browseEnvironmentPlatform);
    const normalizedTarget = caseInsensitive ? trimmedName.toLowerCase() : trimmedName;
    return (
      newProjectParentBrowseResult.entries.find((entry) =>
        caseInsensitive
          ? entry.name.toLowerCase() === normalizedTarget
          : entry.name === normalizedTarget,
      ) ?? null
    );
  }, [
    addProjectCreateFlow,
    browseEnvironmentPlatform,
    isNewProjectFormStep,
    newProjectParentBrowseResult,
  ]);

  const newProjectResolvedTargetPath = useMemo(() => {
    if (!isNewProjectFormStep || !addProjectCreateFlow) {
      return null;
    }
    const trimmedName = addProjectCreateFlow.name.trim();
    const trimmedLocation = addProjectCreateFlow.location.trim();
    if (trimmedName.length === 0 || trimmedLocation.length === 0) {
      return null;
    }
    if (newProjectExistingFolderEntry) {
      return newProjectExistingFolderEntry.fullPath;
    }
    const baseParent = newProjectParentBrowseResult?.parentPath ?? trimmedLocation;
    return joinProjectPath(baseParent, trimmedName, browseEnvironmentPlatform);
  }, [
    addProjectCreateFlow,
    browseEnvironmentPlatform,
    isNewProjectFormStep,
    newProjectExistingFolderEntry,
    newProjectParentBrowseResult?.parentPath,
  ]);

  const newProjectAlreadyAddedProject = useMemo(() => {
    if (!newProjectResolvedTargetPath || !browseEnvironmentId) {
      return null;
    }
    const candidate = resolveProjectPathForDispatch(
      newProjectResolvedTargetPath,
      currentProjectCwdForBrowse,
    );
    return (
      findProjectByPath(
        projects.filter((project) => project.environmentId === browseEnvironmentId),
        candidate,
      ) ?? null
    );
  }, [browseEnvironmentId, currentProjectCwdForBrowse, newProjectResolvedTargetPath, projects]);

  const newProjectPreviewPath = useMemo(() => {
    if (!isNewProjectFormStep || !addProjectCreateFlow || newProjectValidationError !== null) {
      return null;
    }
    const trimmedName = addProjectCreateFlow.name.trim();
    const trimmedLocation = addProjectCreateFlow.location.trim();
    if (trimmedName.length === 0 || trimmedLocation.length === 0) {
      return null;
    }
    const displayParent = newProjectParentBrowseResult?.parentPath ?? trimmedLocation;
    return shortenHomePath(joinProjectPath(displayParent, trimmedName, browseEnvironmentPlatform));
  }, [
    addProjectCreateFlow,
    browseEnvironmentPlatform,
    isNewProjectFormStep,
    newProjectParentBrowseResult?.parentPath,
    newProjectValidationError,
  ]);

  const activeEnvironmentLabel = useMemo(() => {
    if (addProjectEnvironmentOptions.length <= 1 || !browseEnvironmentId) {
      return null;
    }
    return (
      addProjectEnvironmentOptions.find((option) => option.environmentId === browseEnvironmentId)
        ?.label ?? null
    );
  }, [addProjectEnvironmentOptions, browseEnvironmentId]);

  const handleCommitCreateLocation = useCallback((nextLocation: string) => {
    setNewProjectSubmitError(null);
    setAddProjectCreateFlow((previous) =>
      previous
        ? {
            ...previous,
            location: nextLocation,
            pickingLocation: false,
          }
        : null,
    );
    setHighlightedItemValue(null);
    setQuery("");
  }, []);

  const handleBrowseNewProjectLocation = useCallback(() => {
    if (!addProjectCreateFlow) {
      return;
    }
    const trimmedLocation = addProjectCreateFlow.location.trim();
    const initialBrowse =
      trimmedLocation.length > 0 &&
      isFilesystemBrowseQuery(ensureBrowseDirectoryPath(trimmedLocation), browseEnvironmentPlatform)
        ? ensureBrowseDirectoryPath(trimmedLocation)
        : defaultHomeBrowsePath(browseEnvironmentPlatform);
    setAddProjectCreateFlow((previous) =>
      previous ? { ...previous, pickingLocation: true } : null,
    );
    setHighlightedItemValue(null);
    setQuery(initialBrowse);
    setBrowseGeneration((generation) => generation + 1);
  }, [addProjectCreateFlow, browseEnvironmentPlatform]);

  const handleCreateNewProject = useCallback(async () => {
    if (
      !addProjectCreateFlow ||
      isCreatingNewProject ||
      newProjectValidationError !== null ||
      !newProjectResolvedTargetPath
    ) {
      return;
    }
    const trimmedName = addProjectCreateFlow.name.trim();
    if (trimmedName.length === 0) {
      return;
    }

    setIsCreatingNewProject(true);
    setNewProjectSubmitError(null);
    try {
      await handleAddProject(newProjectResolvedTargetPath, {
        title: trimmedName,
        initializeGit:
          addProjectCreateFlow.initializeGit &&
          !createFlowGitMissing &&
          newProjectExistingFolderEntry === null &&
          newProjectAlreadyAddedProject === null,
        ...(createFlowJjAvailable ? { vcsKind: addProjectCreateFlow.vcsKind } : {}),
        onInlineError: (message) => {
          setNewProjectSubmitError(message);
        },
      });
    } finally {
      setIsCreatingNewProject(false);
    }
  }, [
    addProjectCreateFlow,
    createFlowGitMissing,
    createFlowJjAvailable,
    handleAddProject,
    isCreatingNewProject,
    newProjectAlreadyAddedProject,
    newProjectExistingFolderEntry,
    newProjectResolvedTargetPath,
    newProjectValidationError,
  ]);

  function isPrimaryModifierPressed(event: KeyboardEvent<HTMLInputElement>): boolean {
    return useMetaForMod ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  function handleKeyDown(event: KeyboardEvent<HTMLInputElement>): void {
    if (addProjectCloneFlow?.step === "repository" && event.key === "Enter") {
      if (hasHighlightedRemoteRepositoryItem) {
        return;
      }
      event.preventDefault();
      void submitAddProjectCloneFlow();
      return;
    }

    const shouldSubmitBrowsePath =
      canSubmitBrowsePath &&
      event.key === "Enter" &&
      (!hasHighlightedBrowseItem || isPrimaryModifierPressed(event));

    if (shouldSubmitBrowsePath) {
      event.preventDefault();
      if (isCreateLocationBrowseStep) {
        handleCommitCreateLocation(resolvedAddProjectPath);
      } else if (isCloneDestinationStep) {
        void submitAddProjectCloneFlow(resolvedAddProjectPath);
      } else {
        void handleAddProject(resolvedAddProjectPath);
      }
      return;
    }

    if (event.key === "Backspace" && query === "" && isSubmenu) {
      event.preventDefault();
      popView();
    }
  }

  function executeItem(item: CommandPaletteActionItem | CommandPaletteSubmenuItem): void {
    if (item.disabled) {
      return;
    }
    if (item.kind === "submenu") {
      pushView({
        addonIcon: item.addonIcon,
        groups: item.groups,
        ...(item.initialQuery ? { initialQuery: item.initialQuery } : {}),
        environmentId: currentView?.environmentId ?? null,
      });
      return;
    }
    if (!item.keepOpen) {
      closeDialog();
    }
    void item.run().catch((error: unknown) => {
      toastManager.add(
        failureNotice({
          title: "Couldn't run the command",
          error,
        }),
      );
    });
  }

  const handleOpenProjectFromFileManager = useCallback(async () => {
    if (!canUseDesktopFileManager || isPickingProjectFolder) {
      return;
    }
    const api = readLocalApi();
    if (!api) {
      return;
    }

    setIsPickingProjectFolder(true);
    let pickedPath: string | null = null;
    try {
      pickedPath = await api.dialogs.pickFolder(
        fileManagerInitialPath ? { initialPath: fileManagerInitialPath } : undefined,
      );
    } catch {
      // Ignore picker failures and leave the dialog open.
      setIsPickingProjectFolder(false);
      return;
    }
    setIsPickingProjectFolder(false);
    if (!pickedPath) {
      return;
    }
    if (isNewProjectFormStep || isCreateLocationBrowseStep) {
      handleCommitCreateLocation(pickedPath);
      return;
    }
    await handleAddProject(pickedPath);
  }, [
    canUseDesktopFileManager,
    fileManagerInitialPath,
    handleAddProject,
    handleCommitCreateLocation,
    isCreateLocationBrowseStep,
    isNewProjectFormStep,
    isPickingProjectFolder,
  ]);

  // Where the user is in Add project, for the title row.
  const stepTitle =
    addProjectCloneFlow?.step === "repository"
      ? "Choose a repository"
      : addProjectCloneFlow?.step === "confirm"
        ? "Choose where to clone"
        : isCreateLocationBrowseStep
          ? "Choose where to create"
          : isBrowsing
            ? "Choose a folder"
            : currentView?.groups[0]?.value === "environments"
              ? "Choose a computer"
              : currentView?.groups[0]?.value.startsWith("sources:")
                ? "Choose a source"
                : undefined;

  return (
    <CommandDialogPopup
      aria-label="Add project"
      className="p-0"
      data-testid="add-project-dialog"
      finalFocus={() => resolveDialogReturnFocus(session.returnFocus)}
      onBackdropPointerDown={closeDialog}
    >
      {isNewProjectFormStep && addProjectCreateFlow ? (
        <NewProjectStep
          name={addProjectCreateFlow.name}
          location={addProjectCreateFlow.location}
          locationPlaceholder={defaultHomeBrowsePath(browseEnvironmentPlatform)}
          initializeGit={addProjectCreateFlow.initializeGit}
          vcsKind={addProjectCreateFlow.vcsKind}
          canUseJujutsu={createFlowJjAvailable}
          gitMissing={createFlowGitMissing}
          previewPath={newProjectPreviewPath}
          validationError={newProjectValidationError}
          submitError={newProjectSubmitError}
          existingFolderName={newProjectExistingFolderEntry?.name ?? null}
          alreadyAddedProjectName={newProjectAlreadyAddedProject?.name ?? null}
          environmentLabel={activeEnvironmentLabel}
          canGoBack={viewStack.length > 1}
          canPickLocationFromFileManager={canUseDesktopFileManager}
          isPickingLocationFromFileManager={isPickingProjectFolder}
          isSubmitting={isCreatingNewProject}
          onNameChange={(nextName) => {
            setNewProjectSubmitError(null);
            setAddProjectCreateFlow((previous) =>
              previous ? { ...previous, name: nextName } : null,
            );
          }}
          onLocationChange={(nextLocation) => {
            setNewProjectSubmitError(null);
            setAddProjectCreateFlow((previous) =>
              previous ? { ...previous, location: nextLocation } : null,
            );
          }}
          onInitializeGitChange={(nextValue) => {
            setAddProjectCreateFlow((previous) =>
              previous ? { ...previous, initializeGit: nextValue } : null,
            );
          }}
          onVcsKindChange={(nextKind) => {
            setAddProjectCreateFlow((previous) =>
              previous ? { ...previous, vcsKind: nextKind } : null,
            );
          }}
          onBrowseLocation={handleBrowseNewProjectLocation}
          onPickLocationFromFileManager={() => {
            void handleOpenProjectFromFileManager();
          }}
          onBack={popView}
          onCancel={closeDialog}
          onSubmit={() => {
            void handleCreateNewProject();
          }}
        />
      ) : (
        <Command
          key={`${viewStack.length}-${browseGeneration}-${isBrowsing}-${addProjectCloneFlow?.step ?? "none"}-${isCreateLocationBrowseStep ? "loc" : "std"}`}
          aria-label="Add project"
          autoHighlight={
            (isBrowsing || isRemoteProjectCloneFlow) && bareFolderActionGroups.length === 0
              ? false
              : "always"
          }
          mode="none"
          onItemHighlighted={(value) => {
            setHighlightedItemValue(typeof value === "string" ? value : null);
          }}
          onValueChange={handleQueryChange}
          value={query}
        >
          <CommandTitle title="Add project" step={stepTitle} />
          <div className="relative">
            <CommandInput
              className={
                addProjectCloneFlow?.step === "repository"
                  ? "pe-32"
                  : isBrowsing
                    ? willCreateProjectPath || isCreateLocationBrowseStep
                      ? "pe-36"
                      : "pe-16"
                    : undefined
              }
              placeholder={inputPlaceholder}
              wrapperClassName={
                isSubmenu
                  ? "[&_[data-slot=autocomplete-start-addon]]:pointer-events-auto"
                  : undefined
              }
              startAddon={
                isSubmenu ? (
                  <button
                    type="button"
                    className="flex cursor-pointer items-center"
                    aria-label="Back"
                    onClick={popView}
                  >
                    <ArrowLeftIcon />
                  </button>
                ) : (
                  <FolderPlusIcon />
                )
              }
              onKeyDown={handleKeyDown}
            />
            {addProjectCloneFlow?.step === "repository" ? (
              <Button
                variant="outline"
                size="xs"
                tabIndex={-1}
                className="absolute inset-e-2.5 top-1/2 gap-1.5 pe-1 ps-2 -translate-y-1/2"
                aria-label={`${remoteProjectButtonLabel ?? "Continue"} (Enter)`}
                disabled={!canSubmitRemoteProjectFlow}
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => {
                  void submitAddProjectCloneFlow();
                }}
              >
                <span>{isRemoteProjectPending ? "Working" : remoteProjectButtonLabel}</span>
                <KbdGroup className="pointer-events-none -me-0.5 items-center gap-1">
                  <Kbd>Enter</Kbd>
                </KbdGroup>
              </Button>
            ) : isBrowsing ? (
              <Button
                variant="outline"
                size="xs"
                tabIndex={-1}
                className={cn(
                  "absolute inset-e-2.5 top-1/2 pe-1 ps-2 -translate-y-1/2",
                  hasHighlightedBrowseItem ? "gap-1" : "gap-1.5",
                )}
                aria-label={`${submitActionLabel} (${addShortcutLabel})`}
                disabled={
                  relativePathNeedsActiveProject ||
                  (isCloneDestinationStep && isRemoteProjectPending)
                }
                onMouseDown={(event) => {
                  event.preventDefault();
                }}
                onClick={() => {
                  if (relativePathNeedsActiveProject) {
                    return;
                  }
                  if (isCreateLocationBrowseStep) {
                    handleCommitCreateLocation(resolvedAddProjectPath);
                  } else if (isCloneDestinationStep) {
                    void submitAddProjectCloneFlow(resolvedAddProjectPath);
                  } else {
                    void handleAddProject(resolvedAddProjectPath);
                  }
                }}
              >
                <span>
                  {isCloneDestinationStep && isRemoteProjectPending ? "Cloning" : submitActionLabel}
                </span>
                <KbdGroup className="pointer-events-none -me-0.5 items-center gap-1">
                  <Kbd>{hasHighlightedBrowseItem ? `${submitModifierLabel} Enter` : "Enter"}</Kbd>
                </KbdGroup>
              </Button>
            ) : null}
          </div>
          <CommandPanel className="max-h-[min(480px,62vh)]">
            {isProviderRepositorySelectionStep && availableRepositoryHosts.length > 1 ? (
              <div className="flex flex-wrap items-center gap-1.5 border-b border-border/60 px-3 py-2">
                <span className="text-[11px] font-medium text-muted-foreground">Host</span>
                {availableRepositoryHosts.map((host) => {
                  const selected = host === activeRepositoryHost;
                  return (
                    <Button
                      key={host}
                      aria-pressed={selected}
                      size="xs"
                      variant={selected ? "secondary" : "ghost"}
                      onClick={() => {
                        setAddProjectCloneFlow((previous) =>
                          previous?.step === "repository" ? { ...previous, host } : previous,
                        );
                        setHighlightedItemValue(null);
                      }}
                    >
                      {host}
                    </Button>
                  );
                })}
              </div>
            ) : null}
            {remoteProjectContext ? (
              <div className="px-3">
                <div className={COMMAND_SECTION_LABEL_CLASS}>Repository</div>
                <div className={COMMAND_GROUP_CLASS}>
                  <div className={cn(COMMAND_ROW_CLASS, "cursor-default")}>
                    <span className="flex size-4 items-center justify-center [&>svg]:size-4">
                      {remoteProjectContext.icon}
                    </span>
                    <span className="flex min-w-0 flex-col">
                      <span className="wrap-anywhere font-medium text-foreground">
                        {remoteProjectContext.title}
                      </span>
                      {remoteProjectContext.address ? (
                        <span className="wrap-anywhere text-[12.5px] text-muted-foreground">
                          {remoteProjectContext.address}
                        </span>
                      ) : null}
                    </span>
                  </div>
                  {isRemoteProjectCloning ? (
                    <div className="flex items-center gap-3 border-t border-group-divider px-3 py-2 text-[12.5px]">
                      <Spinner className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <p role="status" className="min-w-0 flex-1 text-muted-foreground">
                        Cloning. A large repository can take several minutes. If Git opens a sign-in
                        window, finish signing in there.
                      </p>
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => cloneAbortRef.current?.abort()}
                      >
                        Cancel
                      </Button>
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}
            <CommandPaletteResults
              groups={displayedGroups}
              isLoading={commandResultsLoading}
              keybindings={keybindings}
              query={deferredQuery}
              onExecuteItem={executeItem}
              emptyStateMessage={
                addProjectCloneFlow?.step === "repository"
                  ? (remoteProjectRepositoryEmptyStateMessage ??
                    "Enter a repository path and press Enter to look it up.")
                  : addProjectCloneFlow?.step === "confirm"
                    ? "Choose a destination path and press Enter to clone."
                    : isCreateLocationBrowseStep
                      ? "Choose a parent folder and press Enter to use it."
                      : relativePathNeedsActiveProject
                        ? "Relative paths require an active project."
                        : willCreateProjectPath
                          ? "Press Enter to create this folder and add it as a project."
                          : "No matches."
              }
            />
          </CommandPanel>
          {/* Key hints only help with a keyboard; on touch the footer stays only for its button. */}
          <CommandFooter
            className={cn(
              "pointer-coarse:*:data-[slot=kbd-group]:hidden",
              !canOpenProjectFromFileManager && "pointer-coarse:hidden",
            )}
          >
            <KbdGroup className="items-center gap-1.5">
              <Kbd>
                <ArrowUpIcon />
                <ArrowDownIcon />
              </Kbd>
              <span>Move</span>
            </KbdGroup>
            {addProjectCloneFlow?.step === "repository" ? (
              <KbdGroup className="items-center gap-1.5">
                <Kbd>
                  <CornerDownLeftIcon />
                </Kbd>
                <span>{remoteProjectButtonLabel ?? "Continue"}</span>
              </KbdGroup>
            ) : !canSubmitBrowsePath || hasHighlightedBrowseItem ? (
              <KbdGroup className="items-center gap-1.5">
                <Kbd>
                  <CornerDownLeftIcon />
                </Kbd>
                <span>Select</span>
              </KbdGroup>
            ) : null}
            {isSubmenu ? (
              <KbdGroup className="items-center gap-1.5">
                <Kbd>
                  <DeleteIcon />
                </Kbd>
                <span>Back</span>
              </KbdGroup>
            ) : null}
            <span className="flex-1" />
            {canOpenProjectFromFileManager ? (
              <Button
                variant="ghost"
                size="xs"
                className="h-auto px-2 text-xs text-muted-foreground hover:bg-transparent hover:text-foreground"
                disabled={isPickingProjectFolder}
                onClick={() => {
                  void handleOpenProjectFromFileManager();
                }}
              >
                {`Open in ${editorLabel("file-manager")}`}
              </Button>
            ) : null}
          </CommandFooter>
        </Command>
      )}
    </CommandDialogPopup>
  );
}
