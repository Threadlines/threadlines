import { scopeProjectRef, scopedProjectKey } from "@threadlines/client-runtime";
import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@threadlines/contracts";

import { ensureEnvironmentApi } from "../environmentApi";
import { selectWorkspaceProjectsAcrossEnvironments, useStore } from "../store";
import { useWorktreePickupStore } from "../worktreePickup";
import {
  findProjectByPath,
  inferProjectTitleFromPath,
  normalizeProjectPathForComparison,
} from "./projectPaths";
import { newCommandId, newProjectId } from "./utils";
import { waitForProjectInStore } from "./waitForProject";

/** Longer than the usual wait: nothing can start in a project that isn't here. */
const PROJECT_ARRIVAL_TIMEOUT_MS = 10_000;
/** How long a project may take to show up after the call to make it failed. */
const PROJECT_ARRIVAL_AFTER_ERROR_TIMEOUT_MS = 2_000;

/**
 * Projects asked for that have not shown up yet, by folder. Trying again asks
 * for the same one, which the server makes only once.
 */
const arrivingProjects = new Map<string, { readonly projectId: ProjectId; isMade: boolean }>();

/**
 * The project of a folder that is already on the computer, made now if there
 * is none. Rejects when the folder is gone or the project never shows up.
 */
export async function ensureProjectAtPath(
  environmentId: EnvironmentId,
  path: string,
): Promise<ScopedProjectRef> {
  const existing = findProjectByPath(
    selectWorkspaceProjectsAcrossEnvironments(useStore.getState()).filter(
      (project) => project.environmentId === environmentId,
    ),
    path,
  );
  if (existing) return scopeProjectRef(environmentId, existing.id);

  const key = `${environmentId}:${normalizeProjectPathForComparison(path)}`;
  const arriving = arrivingProjects.get(key) ?? { projectId: newProjectId(), isMade: false };
  arrivingProjects.set(key, arriving);
  const projectRef = scopeProjectRef(environmentId, arriving.projectId);
  let failure: { readonly error: unknown } | null = null;
  if (!arriving.isMade) {
    try {
      // Without `createWorkspaceRootIfMissing`: a folder that has since been
      // deleted is an error, not an empty project.
      await ensureEnvironmentApi(environmentId).orchestration.dispatchCommand({
        type: "project.create",
        commandId: newCommandId(),
        projectId: arriving.projectId,
        title: inferProjectTitleFromPath(path),
        workspaceRoot: path,
        defaultModelSelection: null,
        createdAt: new Date().toISOString(),
      });
      arriving.isMade = true;
    } catch (error) {
      // The connection can drop after the server made it, so look first.
      failure = { error };
    }
  }
  const project = await waitForProjectInStore(projectRef, {
    timeoutMs: failure ? PROJECT_ARRIVAL_AFTER_ERROR_TIMEOUT_MS : PROJECT_ARRIVAL_TIMEOUT_MS,
  });
  if (project === null) {
    throw failure
      ? failure.error
      : new Error("The project hasn't loaded yet. Try again in a moment.");
  }
  arrivingProjects.delete(key);
  // As Add project does: worktrees it already has are laid out for picking.
  useWorktreePickupStore.getState().offer(scopedProjectKey(projectRef));
  return projectRef;
}
