/**
 * Whether this app load has already had its launch moment: the one navigation
 * that lands the user in their work (route restore, or a draft in the folder
 * Threadlines was started from or the default project).
 *
 * The index route consults this to tell a launch apart from a deliberate trip
 * home ("Go to Home", the settings back button): the launch visit redirects,
 * everything after renders the home surface. It lives outside the index route
 * because the launch does not necessarily pass through `/` at all -- a desktop
 * deep link lands directly on a thread route -- and being on any thread means
 * the launch already happened.
 *
 * @module launchVisit
 */
import { scopeProjectRef } from "@threadlines/client-runtime";
import type { ScopedProjectRef } from "@threadlines/contracts";

import { getServerWelcome } from "./rpc/serverState";
import { selectEnvironmentState, useStore } from "./store";

let consumed = false;

export function isLaunchVisitConsumed(): boolean {
  return consumed;
}

export function markLaunchVisitConsumed(): void {
  consumed = true;
}

export function resetLaunchVisitForTests(): void {
  consumed = false;
}

/**
 * The project of the folder Threadlines was started from. Null for any other
 * start, and once that project was removed. It is new until someone sends a
 * message after it was added, here or in another project.
 */
export function readLaunchFolder(): {
  readonly projectRef: ScopedProjectRef;
  readonly isNew: boolean;
} | null {
  const welcome = getServerWelcome();
  if (!welcome?.bootstrapProjectId) return null;
  const { environmentId } = welcome.environment;
  const state = selectEnvironmentState(useStore.getState(), environmentId);
  const project = state.projectById[welcome.bootstrapProjectId];
  if (!project) return null;
  const { createdAt } = project;
  return {
    projectRef: scopeProjectRef(environmentId, project.id),
    isNew:
      createdAt !== undefined &&
      !state.threadIds.some((threadId) => {
        const sentAt = state.sidebarThreadSummaryById[threadId]?.latestUserMessageAt;
        return sentAt != null && sentAt >= createdAt;
      }),
  };
}
