import type { LeadPassCeiling, ScopedThreadRef, ProjectId } from "@threadlines/contracts";
import { withinModeCeiling } from "@threadlines/shared/childThreads";
import { isRoomThread } from "@threadlines/shared/threadParticipants";
import { MessageSquareIcon } from "lucide-react";
import { useState } from "react";

import { useServerKeybindings } from "~/rpc/serverState";
import { selectEnvironmentState, useStore } from "~/store";
import { ITEM_ICON_CLASS, type CommandPaletteActionItem } from "../CommandPalette.logic";
import { CommandPaletteResults } from "../CommandPaletteResults";
import {
  Command,
  CommandDialog,
  CommandDialogPopup,
  CommandFooter,
  CommandInput,
  CommandPanel,
  CommandTitle,
} from "../ui/command";
import { type PeerDestination, peerDestinationToken } from "@threadlines/shared/peerDestination";

export default function PeerChatPicker(props: {
  sender: ScopedThreadRef;
  projectId: ProjectId;
  prompt: string;
  ceiling: LeadPassCeiling;
  onSelect: (destination: PeerDestination) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const keybindings = useServerKeybindings();
  // Only use the list already on this computer. Opening the picker never loads a transcript.
  const env = useStore((state) => selectEnvironmentState(state, props.sender.environmentId));
  const words = query.toLowerCase().trim().split(/\s+/);
  const local: CommandPaletteActionItem[] = [];
  const other: CommandPaletteActionItem[] = [];
  for (const id of env.threadIds) {
    const chat = env.threadShellById[id];
    if (
      !chat ||
      id === props.sender.threadId ||
      chat.archivedAt ||
      chat.attachedToParent ||
      chat.move ||
      chat.pendingMove ||
      chat.movedFrom?.fenced ||
      chat.remoteOrigin ||
      chat.outsideOrigin ||
      env.agentRequestsByThreadId[id]?.hold ||
      chat.outsideWork?.some(
        (work) => work.participantId === (env.threadSessionById[id]?.participantId ?? null),
      ) ||
      isRoomThread({ participants: chat.participants ?? [] })
    )
      continue;
    const project = env.projectById[chat.projectId];
    if (project?.kind !== "workspace") continue;
    const label = [chat.title, project.name].join(" ").toLowerCase();
    if (!words.every((word) => label.includes(word))) continue;
    const destination = { targetProjectId: project.id, threadId: id };
    const reason = !withinModeCeiling(chat, props.ceiling)
      ? "Has more access than this chat"
      : props.prompt.includes(peerDestinationToken(destination))
        ? "Already in draft"
        : null;
    const sameProject = project.id === props.projectId;
    (sameProject ? local : other).push({
      kind: "action",
      value: id,
      title: chat.title,
      ...(reason
        ? { disabled: true, whereLabel: sameProject ? reason : `${project.name} · ${reason}` }
        : sameProject
          ? {}
          : { whereLabel: project.name }),
      timestampAt: chat.updatedAt ?? chat.createdAt,
      threadRef: chat,
      icon: <MessageSquareIcon className={ITEM_ICON_CLASS} />,
      searchTerms: [chat.title, project.name],
      run: async () => props.onSelect(destination),
    });
  }
  const groups = [
    { value: "local", label: "This project", items: local },
    { value: "other", label: "Other projects", items: other },
  ].filter((group) => group.items.length > 0);
  for (const group of groups) {
    group.items.sort(
      (a, b) =>
        Number(!!a.disabled) - Number(!!b.disabled) || b.timestampAt!.localeCompare(a.timestampAt!),
    );
  }
  return (
    <CommandDialog
      open
      onOpenChange={(open) => {
        if (!open) props.onClose();
      }}
    >
      <CommandDialogPopup
        aria-label="Choose a chat"
        finalFocus={false}
        onBackdropPointerDown={props.onClose}
      >
        <Command mode="none" value={query} onValueChange={setQuery}>
          <CommandTitle title="Choose a chat" />
          <CommandInput
            aria-label="Search chats and projects"
            placeholder="Search chats and projects"
          />
          <CommandPanel className="max-h-[min(480px,55vh)]">
            <CommandPaletteResults
              groups={groups}
              emptyStateMessage={
                query.trim() ? "No matching chats." : "No other chats can receive messages here."
              }
              keybindings={keybindings}
              query={query}
              onExecuteItem={(item) => {
                if (item.kind === "action") void item.run();
              }}
            />
          </CommandPanel>
          <CommandFooter>
            Adds a recipient to your draft without sharing its chat history.
          </CommandFooter>
        </Command>
      </CommandDialogPopup>
    </CommandDialog>
  );
}
