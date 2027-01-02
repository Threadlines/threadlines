import { EMPTY_CHILD_REQUEST_STATE, type ScopedThreadRef } from "@threadlines/contracts";
import { scopedThreadKey, scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import { childAttachRefusal } from "@threadlines/shared/childThreads";
import { attentionCompletionAt } from "@threadlines/shared/threadFiling";
import { PLACEMENT_REFUSALS } from "@threadlines/shared/threadPlacement";
import { useCallback, useMemo } from "react";

import { attachedParentKeyOf } from "../components/Sidebar.logic";
import { confirmThreadDeleteWithChildren } from "../components/ThreadDeleteDialog";
import { openThreadMoveDialog } from "../components/ThreadMoveDialog";
import { openThreadPlaceDialog } from "../components/ThreadPlaceDialog";
import { openThreadRenameDialog } from "../components/ThreadRenameDialog";
import {
  countThreadsToStop,
  describeThreadMenu,
  isThreadTurnRunning,
  describeThreadSelectionMenu,
  type ThreadMenuAction,
} from "../components/threadMenu.logic";
import { failureNotice, toastManager } from "../components/ui/toast";
import { copyWithNotice } from "../components/ui/copyWithNotice";
import { readEnvironmentApi } from "../environmentApi";
import { readThreadMoveOffered } from "../environments/links/threadMoves";
import {
  markThreadDoneByKey,
  markThreadUnreadByKey,
  reopenThreadByKey,
} from "../lib/threadInboxSync";
import { stopThreadsUnder } from "../lib/threadSessionCommands";
import { newCommandId } from "../lib/utils";
import { readLocalApi } from "../localApi";
import {
  selectProjectByRef,
  selectSidebarThreadsAcrossEnvironments,
  selectThreadByRef,
  useStore,
} from "../store";
import type { SidebarThreadSummary } from "../types";
import { useSettings } from "./useSettings";
import { readLeadMenuState, setProjectLead } from "../leadChat";
import {
  environmentSupportsThreadPlacement,
  hasThreadsPlacedUnder,
  placeableRefusal,
  placedUnderIn,
} from "../threadPlacement";
import { deletableChildThreadIds, useThreadActions } from "./useThreadActions";

/** The thread a menu is for, and what only its surface knows. */
export interface ThreadMenuTarget {
  readonly threadRef: ScopedThreadRef;
  /** Where the inbox files it, when the menu opens from the inbox; it offers Wrap up or Reopen. */
  readonly inbox?: { readonly isDone: boolean; readonly canMarkDone: boolean } | null;
  /** Renames in place (a sidebar row); without it, a dialog asks for the name. */
  readonly renameInPlace?: (() => void) | undefined;
  /** A row of the inbox's custom order: where it can go, and how to move it there. */
  readonly customOrder?: {
    readonly canMoveUp: boolean;
    readonly canMoveDown: boolean;
    readonly move: (delta: -1 | 1) => void;
  } | null;
}

type MenuPosition = { readonly x: number; readonly y: number };

const errorToast = (title: `Couldn't ${string}`, error: unknown) =>
  toastManager.add(
    failureNotice({
      title,
      error,
    }),
  );

const summariesByKey = (): Map<string, SidebarThreadSummary> =>
  new Map(
    selectSidebarThreadsAcrossEnvironments(useStore.getState()).map(
      (thread) =>
        [scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id)), thread] as const,
    ),
  );

/**
 * A thread's menu, the same wherever a thread is offered: a sidebar row
 * (right-click or a held finger), a general chat, the command palette. It
 * reads the thread as it is when asked, so callers hold nothing but its ref.
 */
export function useThreadMenu() {
  const { archiveThread, deleteThread, pinThread, unpinThread } = useThreadActions();
  const confirmArchive = useSettings<boolean>((settings) => settings.confirmThreadArchive);
  const confirmDelete = useSettings<boolean>((settings) => settings.confirmThreadDelete);

  /** The menu's items for a thread as it is now; null when the app doesn't know the thread. */
  const describe = useCallback((target: ThreadMenuTarget) => {
    const byKey = summariesByKey();
    const threadKey = scopedThreadKey(target.threadRef);
    const thread = byKey.get(threadKey);
    if (!thread) return null;
    const children = [...byKey.values()].filter(
      (candidate) => candidate.archivedAt === null && attachedParentKeyOf(candidate) === threadKey,
    );
    const stopCount = countThreadsToStop(byKey.values(), thread, new Date().toISOString());
    const parent =
      thread.parentThreadId != null
        ? (byKey.get(
            scopedThreadKey(scopeThreadRef(thread.environmentId, thread.parentThreadId)),
          ) ?? null)
        : null;
    const attachedChild = thread.attachedToParent === true && thread.parentThreadId != null;
    const state = useStore.getState();
    const placedUnder = placedUnderIn(state, thread);
    // Offered while something the user can change stands in the way; a lead, a
    // general chat or one another computer started never goes under a thread.
    const placeRefusal = placeableRefusal(state, thread);
    const putUnder =
      environmentSupportsThreadPlacement(thread.environmentId) &&
      (placeRefusal === null || placeRefusal === PLACEMENT_REFUSALS.hasThreads)
        ? { refusal: placeRefusal }
        : null;
    // Put back is offered while the parent is still around to take it; the
    // rules that can refuse it are the server's, read here first so the menu
    // says why.
    const putBack =
      !attachedChild && parent !== null && parent.archivedAt === null
        ? {
            parentTitle: parent.title,
            isThere: placedUnder === parent.id,
            refusal: hasThreadsPlacedUnder(state, thread)
              ? PLACEMENT_REFUSALS.hasThreads
              : childAttachRefusal(
                  {
                    parentThreadId: thread.parentThreadId ?? null,
                    childRequests:
                      selectThreadByRef(useStore.getState(), target.threadRef)?.childRequests ??
                      EMPTY_CHILD_REQUEST_STATE,
                  },
                  {
                    parentThreadId: parent.parentThreadId ?? null,
                    attachedToParent: parent.attachedToParent ?? false,
                    archivedAt: parent.archivedAt,
                    deletedAt: null,
                  },
                  children.length > 0 ||
                    (thread.awaitedChildThreadCount ?? 0) > 0 ||
                    thread.pendingChildApproval === true,
                ),
          }
        : null;
    const full = selectThreadByRef(useStore.getState(), target.threadRef);
    return describeThreadMenu({
      pinned: thread.pinnedAt !== null,
      inbox: target.inbox ?? null,
      attachedChild,
      placed: placedUnder !== null,
      putUnder,
      putBack,
      stopCount,
      moveOffered: readThreadMoveOffered(thread),
      running: isThreadTurnRunning(full?.session),
      customOrder: target.customOrder ?? null,
      lead: readLeadMenuState(useStore.getState(), thread),
    });
  }, []);

  /** Does what the menu item says, for the thread as it is now. */
  /** Does what the item says; "cancelled" when the user said no to a confirmation. */
  const run = useCallback(
    async (action: ThreadMenuAction, target: ThreadMenuTarget): Promise<void | "cancelled"> => {
      const { threadRef } = target;
      const threadKey = scopedThreadKey(threadRef);
      const byKey = summariesByKey();
      const thread = byKey.get(threadKey);
      if (!thread) return;
      switch (action) {
        case "rename":
          if (target.renameInPlace) target.renameInPlace();
          else openThreadRenameDialog(threadRef, thread.title);
          return;
        case "move-up":
          target.customOrder?.move(-1);
          return;
        case "move-down":
          target.customOrder?.move(1);
          return;
        case "pin":
        case "unpin":
          try {
            if (action === "pin") await pinThread(threadRef);
            else await unpinThread(threadRef);
          } catch (error) {
            errorToast(
              action === "pin" ? "Couldn't pin the thread" : "Couldn't unpin the thread",
              error,
            );
          }
          return;
        case "mark-unread":
          markThreadUnreadByKey(threadKey, attentionCompletionAt(thread));
          return;
        case "wrap-up":
          markThreadDoneByKey(threadKey);
          return;
        case "reopen":
          reopenThreadByKey(threadKey);
          return;
        case "stop-children":
          try {
            await stopThreadsUnder(threadRef);
          } catch (error) {
            errorToast("Couldn't stop its threads", error);
          }
          return;
        case "put-under":
          openThreadPlaceDialog(threadRef, thread.title);
          return;
        case "separate":
        case "attach": {
          if (action === "separate" && thread.attachedToParent !== true) {
            try {
              const { moveThreadUnder } = await import("../threadPlacementMoves");
              await moveThreadUnder({ threadRef, under: null });
            } catch (error) {
              errorToast("Couldn't make it its own thread", error);
            }
            return;
          }
          const api = readEnvironmentApi(threadRef.environmentId);
          if (!api) return;
          try {
            await api.orchestration.dispatchCommand({
              type: "thread.parent-attachment.set",
              commandId: newCommandId(),
              threadId: threadRef.threadId,
              attached: action === "attach",
              createdAt: new Date().toISOString(),
            });
          } catch (error) {
            errorToast(
              action === "separate"
                ? "Couldn't make it its own thread"
                : placedUnderIn(useStore.getState(), thread) === thread.parentThreadId
                  ? "Couldn't reconnect the thread"
                  : "Couldn't put the thread back",
              error,
            );
          }
          return;
        }
        case "move":
          openThreadMoveDialog(threadRef);
          return;
        case "make-lead":
        case "stop-lead": {
          // The click does what the item said. Since the menu opened, another
          // client may have done it already (nothing to do) or made it
          // refused (the item would read disabled now).
          const lead = readLeadMenuState(useStore.getState(), thread);
          if (lead === null || lead.kind !== (action === "make-lead" ? "make" : "stop")) return;
          if (lead.kind === "make" && lead.refusal !== null) return;
          const made = await setProjectLead({
            environmentId: thread.environmentId,
            projectId: thread.projectId,
            threadId: lead.kind === "stop" ? null : thread.id,
          });
          // A lead stays at the top of the list: one the user had wrapped up
          // comes back, since the user's own wrap-up outranks the lead's keep.
          if (
            made &&
            lead.kind === "make" &&
            (target.inbox?.isDone === true || thread.doneOverride?.state === "done")
          ) {
            reopenThreadByKey(threadKey);
          }
          return;
        }
        case "copy-path": {
          const project = selectProjectByRef(
            useStore.getState(),
            scopeProjectRef(thread.environmentId, thread.projectId),
          );
          const path = thread.worktreePath ?? project?.cwd ?? null;
          if (!path) {
            errorToast("Couldn't copy the path", new Error("This thread has no folder to copy."));
            return;
          }
          void copyWithNotice(path, "path");
          return;
        }
        case "copy-thread-id":
          void copyWithNotice(thread.id, "thread ID");
          return;
        case "archive": {
          const api = readLocalApi();
          if (
            confirmArchive &&
            api &&
            !(await api.dialogs.confirm(`Archive thread "${thread.title}"?`))
          ) {
            return "cancelled";
          }
          try {
            await archiveThread(threadRef);
          } catch (error) {
            errorToast("Couldn't archive the thread", error);
          }
          return;
        }
        case "delete": {
          const api = readLocalApi();
          // A parent's threads are separated, not deleted, unless the user
          // says so; then exactly the ones the dialog counted go.
          const childIds = deletableChildThreadIds(threadRef);
          if (confirmDelete && childIds.length > 0) {
            const answer = await confirmThreadDeleteWithChildren({
              title: thread.title,
              childCount: childIds.length,
            });
            if (answer === null) return "cancelled";
            await deleteThread(threadRef, answer.withChildren ? { alsoDelete: childIds } : {});
            return;
          }
          if (
            confirmDelete &&
            api &&
            !(await api.dialogs.confirm(
              [
                `Delete thread "${thread.title}"?`,
                "This permanently clears conversation history for this thread.",
              ].join("\n"),
            ))
          ) {
            return "cancelled";
          }
          await deleteThread(threadRef);
          return;
        }
      }
    },
    [archiveThread, confirmArchive, confirmDelete, deleteThread, pinThread, unpinThread],
  );

  /** Opens the thread's menu at `position` and does what is picked. */
  const open = useCallback(
    async (target: ThreadMenuTarget, position: MenuPosition) => {
      const api = readLocalApi();
      const items = describe(target);
      if (!api || items === null) return;
      const clicked = await api.contextMenu.show(items, position);
      if (clicked) await run(clicked, target);
    },
    [describe, run],
  );

  /**
   * The menu over several selected threads (by scoped key). `inboxOf` says
   * where the inbox files each one now (null outside it); `done` runs once
   * the menu acted. The threads are read again after the pick, so a thread
   * that finished while the menu was open is treated as finished.
   */
  const openSelection = useCallback(
    async (
      threadKeys: ReadonlyArray<string>,
      position: MenuPosition,
      inboxOf: (threadKey: string) => ThreadMenuTarget["inbox"],
      done: () => void,
    ) => {
      const api = readLocalApi();
      if (!api || threadKeys.length === 0) return;
      const selected = () => {
        const byKey = summariesByKey();
        return threadKeys.flatMap((key) => {
          const thread = byKey.get(key);
          return thread ? [{ key, thread }] : [];
        });
      };
      const shown = selected();
      if (shown.length === 0) return;
      const clicked = await api.contextMenu.show(
        describeThreadSelectionMenu({
          count: shown.length,
          allPinned: shown.every(({ thread }) => thread.pinnedAt !== null),
        }),
        position,
      );
      if (clicked === null) return;
      const threads = selected();
      const count = threads.length;
      if (count === 0) return;
      const refOf = (thread: SidebarThreadSummary) =>
        scopeThreadRef(thread.environmentId, thread.id);
      const isRunning = (thread: SidebarThreadSummary) => thread.latestTurn?.state === "running";
      switch (clicked) {
        case "mark-unread":
          for (const { key, thread } of threads) {
            markThreadUnreadByKey(key, attentionCompletionAt(thread));
          }
          break;
        case "pin":
        case "unpin":
          for (const { thread } of threads) {
            if ((thread.pinnedAt !== null) === (clicked === "pin")) continue;
            try {
              if (clicked === "pin") await pinThread(refOf(thread));
              else await unpinThread(refOf(thread));
            } catch (error) {
              errorToast(
                clicked === "pin" ? "Couldn't pin the thread" : "Couldn't unpin the thread",
                error,
              );
            }
          }
          break;
        case "wrap-up":
          // Only what its own menu would wrap up: not a pinned or running
          // thread, nor one already wrapped (that would restamp it).
          for (const { key } of threads) {
            const inbox = inboxOf(key);
            if (inbox && !inbox.isDone && inbox.canMarkDone) markThreadDoneByKey(key);
          }
          break;
        case "archive": {
          if (
            confirmArchive &&
            !(await api.dialogs.confirm(`Archive ${count} thread${count === 1 ? "" : "s"}?`))
          ) {
            return;
          }
          for (const { thread } of threads) {
            if (isRunning(thread)) continue;
            try {
              await archiveThread(refOf(thread));
            } catch (error) {
              errorToast("Couldn't archive the thread", error);
            }
          }
          break;
        }
        case "delete": {
          if (
            confirmDelete &&
            !(await api.dialogs.confirm(
              [
                `Delete ${count} thread${count === 1 ? "" : "s"}?`,
                "This permanently clears conversation history for these threads.",
              ].join("\n"),
            ))
          ) {
            return;
          }
          const deletedThreadKeys = new Set(threads.map(({ key }) => key));
          for (const { thread } of threads) {
            await deleteThread(refOf(thread), { deletedThreadKeys });
          }
          break;
        }
      }
      done();
    },
    [archiveThread, confirmArchive, confirmDelete, deleteThread, pinThread, unpinThread],
  );

  // One object while its functions hold, so the rows it is handed to through
  // the sidebar's menu handlers can skip their redraws.
  return useMemo(
    () => ({ describe, run, open, openSelection }),
    [describe, run, open, openSelection],
  );
}
