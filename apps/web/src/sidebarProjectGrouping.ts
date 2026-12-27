import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import type { EnvironmentId, ScopedProjectRef } from "@threadlines/contracts";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKey,
  deriveProjectRowName,
  type ProjectGroupingSettings,
} from "./logicalProject";
import type { Project } from "./types";

export type EnvironmentPresence = "local-only" | "remote-only" | "mixed";

export interface SidebarProjectGroupMember extends Project {
  physicalProjectKey: string;
  environmentLabel: string | null;
}

export interface SidebarProjectSnapshot extends Project {
  projectKey: string;
  displayName: string;
  groupedProjectCount: number;
  environmentPresence: EnvironmentPresence;
  memberProjects: readonly SidebarProjectGroupMember[];
  memberProjectRefs: readonly ScopedProjectRef[];
  remoteEnvironmentLabels: readonly string[];
}

export function buildPhysicalToLogicalProjectKeyMap(input: {
  projects: ReadonlyArray<Project>;
  settings: ProjectGroupingSettings;
}): Map<string, string> {
  const mapping = new Map<string, string>();
  for (const project of input.projects) {
    mapping.set(
      derivePhysicalProjectKey(project),
      deriveLogicalProjectKeyFromSettings(project, input.settings),
    );
  }
  return mapping;
}

/**
 * Puts logical projects in the order a list of physical projects is already in,
 * keeping each one at the position of its first member.
 *
 * Project pickers order their physical list by activity (or by the user's
 * manual order). Grouping several checkouts into one row must not re-sort that
 * list: the same repo on two machines collapses onto whichever of them was
 * touched most recently, and everything else keeps its place.
 */
export function orderSnapshotsByProjectRefs(input: {
  snapshots: ReadonlyArray<SidebarProjectSnapshot>;
  orderedProjectRefs: ReadonlyArray<ScopedProjectRef>;
}): SidebarProjectSnapshot[] {
  const snapshotByScopedRef = new Map<string, SidebarProjectSnapshot>();
  for (const snapshot of input.snapshots) {
    for (const memberRef of snapshot.memberProjectRefs) {
      snapshotByScopedRef.set(scopedProjectKey(memberRef), snapshot);
    }
  }

  const ordered: SidebarProjectSnapshot[] = [];
  const seen = new Set<string>();
  for (const projectRef of input.orderedProjectRefs) {
    const snapshot = snapshotByScopedRef.get(scopedProjectKey(projectRef));
    if (!snapshot || seen.has(snapshot.projectKey)) {
      continue;
    }
    seen.add(snapshot.projectKey);
    ordered.push(snapshot);
  }
  return ordered;
}

export function buildSidebarProjectSnapshots(input: {
  projects: ReadonlyArray<Project>;
  settings: ProjectGroupingSettings;
  primaryEnvironmentId: EnvironmentId | null;
  resolveEnvironmentLabel: (environmentId: EnvironmentId) => string | null;
}): SidebarProjectSnapshot[] {
  const groupedMembers = new Map<string, SidebarProjectGroupMember[]>();
  for (const project of input.projects) {
    const logicalKey = deriveLogicalProjectKeyFromSettings(project, input.settings);
    const member: SidebarProjectGroupMember = {
      ...project,
      physicalProjectKey: derivePhysicalProjectKey(project),
      environmentLabel: input.resolveEnvironmentLabel(project.environmentId),
    };
    const existing = groupedMembers.get(logicalKey);
    if (existing) {
      existing.push(member);
    } else {
      groupedMembers.set(logicalKey, [member]);
    }
  }

  const result: SidebarProjectSnapshot[] = [];
  const seen = new Set<string>();
  for (const project of input.projects) {
    const logicalKey = deriveLogicalProjectKeyFromSettings(project, input.settings);
    if (seen.has(logicalKey)) {
      continue;
    }
    seen.add(logicalKey);

    const members = groupedMembers.get(logicalKey) ?? [];
    const representative =
      (input.primaryEnvironmentId
        ? members.find((member) => member.environmentId === input.primaryEnvironmentId)
        : null) ?? members[0];
    if (!representative) {
      continue;
    }

    const hasLocal =
      input.primaryEnvironmentId !== null &&
      members.some((member) => member.environmentId === input.primaryEnvironmentId);
    const hasRemote =
      input.primaryEnvironmentId !== null
        ? members.some((member) => member.environmentId !== input.primaryEnvironmentId)
        : false;
    const remoteEnvironmentLabels = members
      .filter(
        (member) =>
          input.primaryEnvironmentId !== null &&
          member.environmentId !== input.primaryEnvironmentId,
      )
      .flatMap((member) => (member.environmentLabel ? [member.environmentLabel] : []))
      .filter((label, index, labels) => labels.indexOf(label) === index);

    result.push({
      ...representative,
      projectKey: logicalKey,
      displayName: deriveProjectRowName({
        members,
        primaryEnvironmentId: input.primaryEnvironmentId,
      }),
      groupedProjectCount: members.length,
      environmentPresence:
        hasLocal && hasRemote ? "mixed" : hasRemote ? "remote-only" : "local-only",
      memberProjects: members,
      memberProjectRefs: members.map((member) => scopeProjectRef(member.environmentId, member.id)),
      remoteEnvironmentLabels,
    });
  }

  return addRepositoryToSharedNames(result);
}

/** Tells projects of different repositories apart when they have the same name. */
function addRepositoryToSharedNames(
  rows: ReadonlyArray<SidebarProjectSnapshot>,
): SidebarProjectSnapshot[] {
  const nameKeyOf = (row: SidebarProjectSnapshot) => row.displayName.toLowerCase();
  // General Chats run in a scratch folder, which a repository of the home
  // folder can happen to hold.
  const repositoryOf = (row: SidebarProjectSnapshot) =>
    row.kind === "general-chat" ? undefined : row.repositoryIdentity?.displayName;
  const repositoriesByName = new Map<string, Set<string | undefined>>();
  for (const row of rows) {
    const repositories = repositoriesByName.get(nameKeyOf(row)) ?? new Set<string | undefined>();
    repositoriesByName.set(nameKeyOf(row), repositories.add(repositoryOf(row)));
  }

  return rows.map((row) => {
    const repository = repositoryOf(row);
    return repository && repositoriesByName.get(nameKeyOf(row))!.size > 1
      ? { ...row, displayName: `${row.displayName} (${repository})` }
      : row;
  });
}
