/** The body of "Put under another thread" (ThreadPlaceDialog.tsx). */
import { scopeThreadRef } from "@threadlines/client-runtime";
import { MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { useInboxThreads } from "../hooks/useInboxThreads";
import { threadRowActivityAt } from "../lib/threadSort";
import { useServerKeybindings } from "../rpc/serverState";
import { selectEnvironmentState, useStore } from "../store";
import { parentKeyIn, placementCheck } from "../threadPlacement";
import { moveThreadUnder } from "../threadPlacementMoves";
import { useUiStateStore } from "../uiStateStore";
import { type CommandPaletteActionItem, ITEM_ICON_CLASS } from "./CommandPalette.logic";
import { CommandPaletteResults } from "./CommandPaletteResults";
import { closeThreadPlaceDialog, type ThreadPlaceDialogRequest } from "./ThreadPlaceDialog";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandInput,
  CommandPanel,
  CommandTitle,
} from "./ui/command";
import { failureNotice, toastManager } from "./ui/toast";

export function ThreadPlaceDialogContent({
  request,
}: {
  readonly request: ThreadPlaceDialogRequest;
}) {
  const { threadRef } = request;
  const [query, setQuery] = useState("");
  const keybindings = useServerKeybindings();
  const state = useStore();
  // Wrapped threads are left out: nothing shows under one until it is reopened.
  const { entries } = useInboxThreads();
  const { projectById, sidebarThreadSummaryById } = selectEnvironmentState(
    state,
    threadRef.environmentId,
  );
  const thread = sidebarThreadSummaryById[threadRef.threadId];
  const words = query.toLowerCase().trim().split(/\s+/);
  const local: CommandPaletteActionItem[] = [];
  const other: CommandPaletteActionItem[] = [];
  const parentKey = thread === undefined ? null : parentKeyIn(state, thread);
  const refusalUnder = thread === undefined ? null : placementCheck(state, thread);
  for (const { thread: candidate, threadKey, isDone } of entries) {
    if (isDone || candidate.environmentId !== threadRef.environmentId) continue;
    const project = projectById[candidate.projectId];
    if (thread === undefined || project === undefined || threadKey === parentKey) continue;
    const label = `${candidate.title} ${project.name}`.toLowerCase();
    if (!words.every((word) => label.includes(word))) continue;
    if (refusalUnder?.(candidate) !== null) continue;
    const sameProject = candidate.projectId === thread.projectId;
    (sameProject ? local : other).push({
      kind: "action",
      value: candidate.id,
      title: candidate.title,
      ...(sameProject ? {} : { whereLabel: project.name }),
      timestampAt: threadRowActivityAt(candidate),
      icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      searchTerms: [candidate.title, project.name],
      run: async () => {
        closeThreadPlaceDialog();
        try {
          await moveThreadUnder({
            threadRef,
            under: scopeThreadRef(candidate.environmentId, candidate.id),
          });
          useUiStateStore.getState().setChildThreadFamilyOpen(threadKey, true);
        } catch (error) {
          toastManager.add(failureNotice({ title: "Couldn't move the thread", error }));
        }
      },
    });
  }
  const groups = [
    { value: "local", label: "This project", items: local },
    { value: "other", label: "Other projects", items: other },
  ].filter((group) => group.items.length > 0);
  for (const group of groups) {
    group.items.sort((left, right) => right.timestampAt!.localeCompare(left.timestampAt!));
  }
  return (
    <CommandDialog
      open
      onOpenChange={(open) => {
        if (!open) closeThreadPlaceDialog();
      }}
    >
      <CommandDialogPopup
        aria-label="Put under another thread"
        data-testid="thread-place-dialog"
        finalFocus={false}
        onBackdropPointerDown={closeThreadPlaceDialog}
      >
        <Command mode="none" value={query} onValueChange={setQuery}>
          <CommandTitle title="Put under another thread" step={request.title} />
          <CommandInput aria-label="Search threads" placeholder="Search threads" />
          <CommandPanel className="max-h-[min(480px,55vh)]">
            <CommandPaletteResults
              groups={groups}
              emptyStateMessage={
                query.trim()
                  ? "No matching threads."
                  : "No other open threads on this computer to put it under."
              }
              keybindings={keybindings}
              query={query}
              onExecuteItem={(item) => {
                if (item.kind === "action") void item.run();
              }}
            />
          </CommandPanel>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
