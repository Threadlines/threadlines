import { scopeThreadRef } from "@threadlines/client-runtime";
import type { ScopedThreadRef, ThreadId } from "@threadlines/contracts";

import { getPrimaryKnownEnvironment } from "./environments/primary";
import { getPreferredSavedEnvironmentRecord } from "./environments/runtime";
import { readLastVisitedThreadRoute } from "./lastVisitedThreadRoute";
import { isLaunchVisitConsumed } from "./launchVisit";
import { useStore } from "./store";

/**
 * The thread the launch visit to `/` reopens (see the index route), known
 * before the workspace has loaded. Null for a draft, for nothing to reopen and
 * after the launch. The thread may no longer exist.
 */
export function readLaunchThreadRef(): ScopedThreadRef | null {
  if (isLaunchVisitConsumed()) {
    return null;
  }
  const environmentId =
    getPrimaryKnownEnvironment()?.environmentId ??
    useStore.getState().activeEnvironmentId ??
    getPreferredSavedEnvironmentRecord()?.environmentId ??
    null;
  const entry = readLastVisitedThreadRoute(environmentId);
  return environmentId && entry?.kind === "server"
    ? scopeThreadRef(environmentId, entry.threadId as ThreadId)
    : null;
}
