import { scopedProjectKey, scopeProjectRef } from "@threadlines/client-runtime";
import {
  USAGE_CONTRACT_VERSION,
  type EnvironmentId,
  type UsageProject,
} from "@threadlines/contracts";
import { mergeUsageProjects } from "@threadlines/shared/usageMerge";
import { useMemo } from "react";

import { useSettings } from "~/hooks/useSettings";
import { useSidebarProjectSnapshots } from "~/hooks/useSidebarProjectSnapshots";
import type { UsageAcrossEnvironments, UsageEnvironmentReport } from "~/lib/usageReactQuery";
import {
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
  type ProjectGroupingMode,
} from "~/logicalProject";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";

import { assignUsageProjectSlots, type UsageProjects } from "./usageView.logic";

/** One of the folders a project's usage came from. */
export interface UsageProjectPlace {
  readonly environmentId: EnvironmentId;
  readonly path: string;
}

/** The usage split by project, with who each project is and where it lives. */
export interface UsageProjectDirectory extends UsageProjects {
  readonly places: ReadonlyMap<string, readonly UsageProjectPlace[]>;
  /**
   * The folder to read each project's icon from. Only projects that are open in
   * Threadlines have one: looking into any other folder can make macOS ask the
   * person for permission.
   */
  readonly iconFolders: ReadonlyMap<string, UsageProjectPlace>;
}

/**
 * Names the projects the servers reported the way the sidebar does, so one
 * repository on two computers is one row in both places. A project that is no
 * longer in the sidebar falls back to its repository, then to its folder.
 */
export function buildUsageProjectDirectory(input: {
  readonly environments: readonly UsageEnvironmentReport[];
  readonly snapshots: readonly Pick<
    SidebarProjectSnapshot,
    "cwd" | "displayName" | "environmentId" | "memberProjectRefs" | "projectKey"
  >[];
  readonly groupingMode: ProjectGroupingMode;
}): UsageProjectDirectory {
  const snapshotByRef = new Map(
    input.snapshots.flatMap((snapshot) =>
      snapshot.memberProjectRefs.map((ref) => [scopedProjectKey(ref), snapshot] as const),
    ),
  );
  const snapshotByKey = new Map(input.snapshots.map((snapshot) => [snapshot.projectKey, snapshot]));
  const labels = new Map<string, string>();
  const places = new Map<string, UsageProjectPlace[]>();
  const iconFolders = new Map<string, UsageProjectPlace>();

  const keyOf = (environmentId: EnvironmentId, project: UsageProject): string => {
    const known =
      project.projectId === null
        ? undefined
        : snapshotByRef.get(scopedProjectKey(scopeProjectRef(environmentId, project.projectId)));
    const key =
      known?.projectKey ??
      (input.groupingMode === "separate" ? undefined : project.repositoryKey) ??
      derivePhysicalProjectKeyFromPath(environmentId, project.path);
    const snapshot = known ?? snapshotByKey.get(key);
    if (snapshot) {
      labels.set(key, snapshot.displayName);
      iconFolders.set(key, { environmentId: snapshot.environmentId, path: snapshot.cwd });
    } else if (!labels.has(key)) {
      labels.set(key, project.name);
    }
    places.set(key, [...(places.get(key) ?? []), { environmentId, path: project.path }]);
    return key;
  };

  const merged = mergeUsageProjects(
    input.environments.flatMap(({ environmentId, label, summary }) =>
      summary ? [{ environmentId, label, summary }] : [],
    ),
    USAGE_CONTRACT_VERSION,
    keyOf,
  );
  return { merged, labels, places, iconFolders, slots: assignUsageProjectSlots(merged) };
}

/** The scan by project, or null while it loads and when no computer can split its usage. */
export function useUsageProjectDirectory(
  scan: UsageAcrossEnvironments | null,
): UsageProjectDirectory | null {
  const snapshots = useSidebarProjectSnapshots();
  const groupingMode = useSettings(
    (settings) => selectProjectGroupingSettings(settings).sidebarProjectGroupingMode,
  );
  return useMemo(() => {
    if (!scan?.environments.some((environment) => environment.summary?.projects)) return null;
    return buildUsageProjectDirectory({ environments: scan.environments, snapshots, groupingMode });
  }, [groupingMode, scan, snapshots]);
}
