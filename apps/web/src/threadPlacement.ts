/**
 * Threads the user puts under one another in the sidebar, on the client: what
 * one is under, and why one can't go somewhere. It only moves rows; no agent
 * hears of it. The rules are the server's (@threadlines/shared/threadPlacement),
 * read here first so a drop or a menu item can say why. The commands that do
 * the moving are in threadPlacementMoves.ts.
 */
import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import type { EnvironmentId, ThreadId } from "@threadlines/contracts";
import {
  PLACEMENT_REFUSALS,
  type PlacementThread,
  placedUnderNow,
  threadPlaceableRefusal,
  threadPlacementRefusal,
} from "@threadlines/shared/threadPlacement";

import { familyParentKeyOf } from "./components/Sidebar.logic";
import { readEnvironmentDescriptor } from "./environments/runtime";
import { projectLeadRef } from "./leadChat";
import { type AppState, selectEnvironmentState, selectProjectByRef } from "./store";
import type { SidebarThreadSummary } from "./types";

/** Whether a computer keeps where the user puts its threads (capability `threadPlacement`). */
export function environmentSupportsThreadPlacement(environmentId: EnvironmentId): boolean {
  return readEnvironmentDescriptor(environmentId)?.capabilities.threadPlacement === true;
}

const placementFacts = (thread: SidebarThreadSummary): PlacementThread => ({
  id: thread.id,
  parentThreadId: thread.parentThreadId ?? null,
  attachedToParent: thread.attachedToParent ?? false,
  placedUnderThreadId: thread.placedUnderThreadId ?? null,
  archivedAt: thread.archivedAt,
  remoteOrigin: thread.remoteOrigin,
});

function finderIn(state: AppState, environmentId: EnvironmentId) {
  const { sidebarThreadSummaryById } = selectEnvironmentState(state, environmentId);
  return (threadId: ThreadId) => {
    const thread = sidebarThreadSummaryById[threadId];
    return thread === undefined ? null : placementFacts(thread);
  };
}

const projectOf = (state: AppState, thread: SidebarThreadSummary) =>
  selectProjectByRef(state, scopeProjectRef(thread.environmentId, thread.projectId));

function placeableFacts(state: AppState, thread: SidebarThreadSummary) {
  const project = projectOf(state, thread);
  return {
    thread: placementFacts(thread),
    isLead: project !== undefined && projectLeadRef(state, project)?.threadId === thread.id,
    isGeneralChat: project?.kind === "general-chat",
    hasThreadsUnderIt: hasThreadsPlacedUnder(state, thread),
  };
}

/** Whether the user put threads, not archived, under this one. */
export function hasThreadsPlacedUnder(state: AppState, thread: SidebarThreadSummary): boolean {
  return Object.values(
    selectEnvironmentState(state, thread.environmentId).sidebarThreadSummaryById,
  ).some(
    (candidate) => candidate.archivedAt === null && candidate.placedUnderThreadId === thread.id,
  );
}

/** The thread this one sits under because the user put it there, or null. */
export const placedUnderIn = (state: AppState, thread: SidebarThreadSummary): ThreadId | null =>
  placedUnderNow(placementFacts(thread), finderIn(state, thread.environmentId));

/**
 * The key of the thread this one is under: its own starter while it answers to
 * it, which can be on another computer, else where the user put it.
 */
export function parentKeyIn(state: AppState, thread: SidebarThreadSummary): string | null {
  const starterKey = familyParentKeyOf(thread);
  if (starterKey !== null) return starterKey;
  const under = placedUnderIn(state, thread);
  return under === null ? null : scopedThreadKey(scopeThreadRef(thread.environmentId, under));
}

/** Why the thread can't go under any other, or null. */
export const placeableRefusal = (state: AppState, thread: SidebarThreadSummary): string | null =>
  threadPlaceableRefusal(placeableFacts(state, thread));

/** Asks, of one thread after another, why `thread` can't go under it; null when it can. */
export function placementCheck(
  state: AppState,
  thread: SidebarThreadSummary,
): (under: SidebarThreadSummary) => string | null {
  const facts = placeableFacts(state, thread);
  const findThread = finderIn(state, thread.environmentId);
  const supported = environmentSupportsThreadPlacement(thread.environmentId);
  return (under) => {
    if (thread.environmentId !== under.environmentId) return PLACEMENT_REFUSALS.otherComputer;
    const refusal = threadPlacementRefusal({
      ...facts,
      under: placementFacts(under),
      isUnderGeneralChat: projectOf(state, under)?.kind === "general-chat",
      findThread,
    });
    if (refusal !== null || supported) return refusal;
    const label = readEnvironmentDescriptor(thread.environmentId)?.label ?? "that computer";
    return `Update Threadlines on ${label} to put a thread under another.`;
  };
}
