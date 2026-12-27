import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import {
  GENERAL_CHATS_PROJECT_ID,
  type EnvironmentId,
  type ScopedProjectRef,
} from "@threadlines/contracts";
import {
  DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE,
  type SidebarProjectGroupingMode,
  type UnifiedSettings,
} from "@threadlines/contracts/settings";
import { normalizeProjectPathForComparison } from "./lib/projectPaths";
import type { Project } from "./types";

export interface ProjectGroupingSettings {
  sidebarProjectGroupingMode: SidebarProjectGroupingMode;
  sidebarProjectGroupingOverrides: Record<string, SidebarProjectGroupingMode>;
}

export type ProjectGroupingMode = SidebarProjectGroupingMode;

export function selectProjectGroupingSettings(settings: UnifiedSettings): ProjectGroupingSettings {
  return {
    sidebarProjectGroupingMode: settings.sidebarProjectGroupingMode,
    sidebarProjectGroupingOverrides: settings.sidebarProjectGroupingOverrides,
  };
}

function uniqueNonEmptyValues(values: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    unique.push(trimmed);
  }
  return unique;
}

/**
 * A project's folder from its repository's root, `/`-separated: "" at the
 * root, null when the root isn't known or the project isn't under it.
 */
export function deriveRepositoryRelativeProjectPath(
  project: Pick<Project, "cwd" | "repositoryIdentity">,
): string | null {
  const rootPath = project.repositoryIdentity?.rootPath?.trim();
  if (!rootPath) {
    return null;
  }

  const normalizedProjectPath = normalizeProjectPathForComparison(project.cwd);
  const normalizedRootPath = normalizeProjectPathForComparison(rootPath);
  if (normalizedProjectPath.length === 0 || normalizedRootPath.length === 0) {
    return null;
  }

  if (normalizedProjectPath === normalizedRootPath) {
    return "";
  }

  const separator = normalizedRootPath.includes("\\") ? "\\" : "/";
  const rootPrefix = `${normalizedRootPath}${separator}`;
  if (!normalizedProjectPath.startsWith(rootPrefix)) {
    return null;
  }

  return normalizedProjectPath.slice(rootPrefix.length).replaceAll("\\", "/");
}

export function derivePhysicalProjectKeyFromPath(environmentId: string, cwd: string): string {
  return `${environmentId}:${normalizeProjectPathForComparison(cwd)}`;
}

export function derivePhysicalProjectKey(project: Pick<Project, "environmentId" | "cwd">): string {
  return derivePhysicalProjectKeyFromPath(project.environmentId, project.cwd);
}

export function deriveProjectGroupingOverrideKey(
  project: Pick<Project, "environmentId" | "cwd">,
): string {
  return derivePhysicalProjectKey(project);
}

// Key under which a project's manual sort order (projectOrder) is stored.
// Must stay aligned with the writer side in `uiStateStore.syncProjects` and
// the drag handlers in `Sidebar` so readers and writers agree.
export function getProjectOrderKey(project: Pick<Project, "environmentId" | "cwd">): string {
  return derivePhysicalProjectKey(project);
}

export function resolveProjectGroupingMode(
  project: Pick<Project, "environmentId" | "cwd">,
  settings: ProjectGroupingSettings,
): SidebarProjectGroupingMode {
  return (
    settings.sidebarProjectGroupingOverrides?.[deriveProjectGroupingOverrideKey(project)] ??
    settings.sidebarProjectGroupingMode
  );
}

function deriveRepositoryScopedKey(
  project: Pick<Project, "cwd" | "repositoryIdentity">,
  groupingMode: SidebarProjectGroupingMode,
): string | null {
  const canonicalKey = project.repositoryIdentity?.canonicalKey;
  if (!canonicalKey) {
    return null;
  }

  if (groupingMode === "repository") {
    return canonicalKey;
  }

  const relativeProjectPath = deriveRepositoryRelativeProjectPath(project);
  if (relativeProjectPath === null) {
    return canonicalKey;
  }

  return relativeProjectPath.length === 0
    ? canonicalKey
    : `${canonicalKey}::${relativeProjectPath}`;
}

export function deriveLogicalProjectKey(
  project: Pick<Project, "environmentId" | "id" | "cwd" | "repositoryIdentity"> &
    Partial<Pick<Project, "kind">>,
  options?: {
    groupingMode?: SidebarProjectGroupingMode;
  },
): string {
  if (project.kind === "general-chat" || project.id === GENERAL_CHATS_PROJECT_ID) {
    return scopedProjectKey(scopeProjectRef(project.environmentId, project.id));
  }

  const groupingMode = options?.groupingMode ?? DEFAULT_SIDEBAR_PROJECT_GROUPING_MODE;
  if (groupingMode === "separate") {
    return derivePhysicalProjectKey(project);
  }

  return (
    deriveRepositoryScopedKey(project, groupingMode) ??
    derivePhysicalProjectKey(project) ??
    scopedProjectKey(scopeProjectRef(project.environmentId, project.id))
  );
}

export function deriveLogicalProjectKeyFromSettings(
  project: Pick<Project, "environmentId" | "id" | "cwd" | "repositoryIdentity"> &
    Partial<Pick<Project, "kind">>,
  settings: ProjectGroupingSettings,
): string {
  return deriveLogicalProjectKey(project, {
    groupingMode: resolveProjectGroupingMode(project, settings),
  });
}

export function deriveLogicalProjectKeyFromRef(
  projectRef: ScopedProjectRef,
  project:
    | (Pick<Project, "environmentId" | "id" | "cwd" | "repositoryIdentity"> &
        Partial<Pick<Project, "kind">>)
    | null
    | undefined,
  options?: {
    groupingMode?: SidebarProjectGroupingMode;
  },
): string {
  return project ? deriveLogicalProjectKey(project, options) : scopedProjectKey(projectRef);
}

/** Names a project row after this computer's copy, or else the copy added first. */
export function deriveProjectRowName(input: {
  members: ReadonlyArray<
    Pick<Project, "createdAt" | "cwd" | "environmentId" | "name" | "repositoryIdentity">
  >;
  primaryEnvironmentId: EnvironmentId | null;
}): string {
  // The list's own order won't do: it follows which computer connected first.
  const oldestFirst = input.members.toSorted((left, right) =>
    (left.createdAt ?? "").localeCompare(right.createdAt ?? ""),
  );
  const namesake =
    oldestFirst.find((member) => member.environmentId === input.primaryEnvironmentId) ??
    oldestFirst[0]!;

  // One folder's name would hide the others in its row.
  return mixesRepositoryFolders(input.members)
    ? deriveRepositoryLabel({ representative: namesake, members: input.members })
    : namesake.name;
}

/** Whether a row holds different folders of its repository, not just copies of one. */
function mixesRepositoryFolders(
  members: ReadonlyArray<Pick<Project, "cwd" | "environmentId" | "repositoryIdentity">>,
): boolean {
  const folders = members.map((member) => {
    const folder = deriveRepositoryRelativeProjectPath(member);
    // Windows paths arrive in lower case, others as they are on disk.
    if (folder !== null) return folder.toLowerCase();
    // A folder opened through a link can't be placed. It counts as the root
    // only when its computer has nothing else in the row.
    const hasNeighbor = members.some(
      (other) => other !== member && other.environmentId === member.environmentId,
    );
    return hasNeighbor ? member.cwd : "";
  });
  return new Set(folders).size > 1;
}

function deriveRepositoryLabel(input: {
  representative: Pick<Project, "name" | "repositoryIdentity">;
  members: ReadonlyArray<Pick<Project, "name" | "repositoryIdentity">>;
}): string {
  const sharedDisplayNames = uniqueNonEmptyValues(
    input.members.map((member) => member.repositoryIdentity?.displayName),
  );
  if (sharedDisplayNames.length === 1) {
    return sharedDisplayNames[0]!;
  }

  const sharedRepositoryNames = uniqueNonEmptyValues(
    input.members.map((member) => member.repositoryIdentity?.name),
  );
  if (sharedRepositoryNames.length === 1) {
    return sharedRepositoryNames[0]!;
  }

  return input.representative.name;
}
