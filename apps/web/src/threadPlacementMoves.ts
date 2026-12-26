/**
 * The commands that move a thread in the sidebar, order it and take the move
 * back. Apart from the rules the rows and menus read (threadPlacement.ts), so
 * startup goes without them.
 */
import { scopedThreadKey } from "@threadlines/client-runtime";
import {
  type EnvironmentId,
  type ScopedThreadRef,
  THREAD_CHILD_ORDER_MAX,
  type ThreadId,
} from "@threadlines/contracts";
import { PLACEMENT_REFUSALS, sortByChildOrder } from "@threadlines/shared/threadPlacement";

import type { SwipeUndo } from "./components/sidebar/SwipeUndoBar";
import { readEnvironmentApi } from "./environmentApi";
import { readEnvironmentDescriptor } from "./environments/runtime";
import { compareFamilyChildren } from "./lib/threadSort";
import { newCommandId } from "./lib/utils";
import {
  type AppState,
  selectSidebarThreadsAcrossEnvironments,
  selectSidebarThreadSummaryByRef,
  useStore,
} from "./store";
import { parentKeyIn, placedUnderIn } from "./threadPlacement";

/**
 * The order of the threads under one, with `movingId` before `beforeId`, or
 * last. It names every thread under it, so each keeps its place: the wrapped
 * ones the sidebar doesn't show, and the ones its agent started on other
 * computers.
 */
function childOrderWith(
  state: AppState,
  under: ScopedThreadRef,
  movingId: ThreadId,
  beforeId: ThreadId | null,
): ThreadId[] {
  const underKey = scopedThreadKey(under);
  const threads = selectSidebarThreadsAcrossEnvironments(state).filter(
    (thread) => thread.id !== movingId && parentKeyIn(state, thread) === underKey,
  );
  const order = sortByChildOrder(
    threads,
    selectSidebarThreadSummaryByRef(state, under)?.childOrder,
    (thread) => thread.id,
    compareFamilyChildren,
  ).map((thread) => thread.id);
  const index = beforeId === null ? -1 : order.indexOf(beforeId);
  order.splice(index === -1 ? order.length : index, 0, movingId);
  return order.slice(0, THREAD_CHILD_ORDER_MAX);
}

function apiFor(environmentId: EnvironmentId) {
  const api = readEnvironmentApi(environmentId);
  if (!api) {
    const label = readEnvironmentDescriptor(environmentId)?.label ?? "that computer";
    throw new Error(`This app isn't connected to ${label}.`);
  }
  return api.orchestration;
}

/**
 * Puts a thread under another one (before `beforeId`, else last), or takes it
 * out (`under` null). Under the thread it is already under, which can be on
 * another computer, it only changes place. Answers how to take the move back
 * (`SwipeUndo.undo`), or null when it only changed place. Rejects when the
 * server refuses, with its words.
 */
export async function moveThreadUnder(input: {
  readonly threadRef: ScopedThreadRef;
  readonly under: ScopedThreadRef | null;
  readonly beforeId?: ThreadId | null | undefined;
}): Promise<SwipeUndo["undo"] | null> {
  const { threadRef, under } = input;
  const { environmentId, threadId } = threadRef;
  const state = useStore.getState();
  const thread = selectSidebarThreadSummaryByRef(state, threadRef);
  if (thread === undefined) throw new Error(PLACEMENT_REFUSALS.gone);
  const childOrder =
    under === null ? undefined : childOrderWith(state, under, threadId, input.beforeId ?? null);
  if (
    under !== null &&
    childOrder !== undefined &&
    parentKeyIn(state, thread) === scopedThreadKey(under)
  ) {
    await apiFor(under.environmentId).dispatchCommand({
      type: "thread.child-order.set",
      commandId: newCommandId(),
      threadId: under.threadId,
      childOrder,
      createdAt: new Date().toISOString(),
    });
    return null;
  }
  if (under !== null && under.environmentId !== environmentId) {
    throw new Error(PLACEMENT_REFUSALS.otherComputer);
  }
  const underId = under?.threadId ?? null;
  const wasPlacedUnder = placedUnderIn(state, thread);
  const wasAttached = thread.attachedToParent === true && thread.parentThreadId != null;
  await apiFor(environmentId).dispatchCommand({
    type: "thread.place",
    commandId: newCommandId(),
    threadId,
    underThreadId: underId,
    ...(childOrder !== undefined ? { childOrder } : {}),
    createdAt: new Date().toISOString(),
  });
  return async () => {
    const now = selectSidebarThreadSummaryByRef(useStore.getState(), threadRef);
    if (now === undefined) return PLACEMENT_REFUSALS.gone;
    // Moved again since, here or on another device: that move stands.
    if (now.attachedToParent === true || (now.placedUnderThreadId ?? null) !== underId) {
      return "This thread moved again.";
    }
    await apiFor(environmentId).dispatchCommand(
      wasAttached
        ? {
            type: "thread.parent-attachment.set",
            commandId: newCommandId(),
            threadId,
            attached: true,
            createdAt: new Date().toISOString(),
          }
        : {
            type: "thread.place",
            commandId: newCommandId(),
            threadId,
            underThreadId: wasPlacedUnder,
            createdAt: new Date().toISOString(),
          },
    );
  };
}
