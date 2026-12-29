import { scopeThreadRef } from "@threadlines/client-runtime";
import type { ScopedThreadRef } from "@threadlines/contracts";
import { parseChatHref } from "@threadlines/shared/chatReads";
import { useRouter } from "@tanstack/react-router";
import { MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useCommandPaletteStore } from "../../commandPaletteStore";
import { readEnvironmentApi } from "../../environmentApi";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../../environments/runtime";
import { chatLinkLabel } from "../../lib/chatMarkdownDocument";
import { cn } from "../../lib/utils";
import { selectEnvironmentState, selectSidebarThreadSummaryByRef, useStore } from "../../store";
import { useComputerLabel } from "../sidebar/linkedComputers";
import { failureNotice, toastManager } from "../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  MARKDOWN_FILE_LINK_CLASS_NAME,
  MARKDOWN_FILE_LINK_ICON_CLASS_NAME,
  MARKDOWN_FILE_LINK_LABEL_CLASS_NAME,
} from "./markdownChipClasses";

/**
 * A `threadlines-chat:` link in a reply, as a chip naming the chat. Clicking
 * opens it here, an archived one in the archive's reader. A chat on a computer
 * this app isn't connected to can't open, so that chip only says where it is.
 * A link that names no chat reads as its own words.
 */
export function ChatLink({
  href,
  linkText,
  className,
  children,
}: {
  readonly href: string;
  /** The link's own words, as plain text. */
  readonly linkText: string;
  readonly className?: string | undefined;
  /** What the link drew as markdown, shown when it names no chat. */
  readonly children: ReactNode;
}) {
  const target = parseChatHref(href);
  if (target === null) return children;
  return (
    <ChatChip
      chat={scopeThreadRef(target.environmentId, target.threadId)}
      label={chatLinkLabel(linkText)}
      className={className}
    />
  );
}

function ChatChip({
  chat,
  label,
  className,
}: {
  readonly chat: ScopedThreadRef;
  readonly label: string;
  readonly className: string | undefined;
}) {
  // Outside a router (a transcript rendered on its own) the chip still draws.
  const router: ReturnType<typeof useRouter> | undefined = useRouter({ warn: false });
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const connected = useSavedEnvironmentRuntimeStore(
    (state) =>
      chat.environmentId === primaryEnvironmentId ||
      state.byId[chat.environmentId]?.connectionState === "connected",
  );
  const computer = useComputerLabel()(chat.environmentId, "another computer");
  const content = (
    <>
      <MessageSquareIcon
        aria-hidden
        className={cn(MARKDOWN_FILE_LINK_ICON_CLASS_NAME, "text-current")}
      />
      <span className={cn(MARKDOWN_FILE_LINK_LABEL_CLASS_NAME, "font-sans")}>{label}</span>
    </>
  );
  if (!connected) {
    return (
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              role="link"
              aria-disabled="true"
              tabIndex={0}
              className={cn(MARKDOWN_FILE_LINK_CLASS_NAME, className)}
              data-chat-link={chat.threadId}
              data-elsewhere=""
            >
              {content}
            </span>
          }
        />
        <TooltipPopup side="top" className="text-[11px] leading-tight">
          This app isn't connected to {computer}
        </TooltipPopup>
      </Tooltip>
    );
  }
  const path = `/${encodeURIComponent(chat.environmentId)}/${encodeURIComponent(chat.threadId)}`;
  const open = () => {
    const state = useStore.getState();
    const goThere = () =>
      void router?.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId: chat.environmentId, threadId: chat.threadId },
      });
    if (selectSidebarThreadSummaryByRef(state, chat)?.archivedAt === null) return goThere();
    // While its computer's chats still load, one that isn't archived may yet
    // be there: the route waits for them.
    const loaded = selectEnvironmentState(state, chat.environmentId).bootstrapComplete;
    void openArchived(chat, label, computer, loaded ? undefined : goThere);
  };
  return (
    <a
      href={router ? router.history.createHref(path) : path}
      className={cn(MARKDOWN_FILE_LINK_CLASS_NAME, "chat-markdown-place-link", className)}
      data-chat-link={chat.threadId}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        open();
      }}
      // Enter already follows a link; the chip reads as a button, so Space does too.
      onKeyDown={(event) => {
        if (event.key === " ") {
          event.preventDefault();
          open();
        }
      }}
    >
      {content}
    </a>
  );
}

/** Reads it first: a chat that is neither listed nor archived is gone, and only its computer knows. */
async function openArchived(
  chat: ScopedThreadRef,
  title: string,
  computer: string,
  notArchived?: () => void,
): Promise<void> {
  try {
    const api = readEnvironmentApi(chat.environmentId);
    if (!api) throw new Error(`This app isn't connected to ${computer}.`);
    await api.orchestration.readArchivedThread({ threadId: chat.threadId });
  } catch (error) {
    const gone = error instanceof Error && error.message.includes("no longer in the archive");
    if (gone && notArchived) return notArchived();
    toastManager.add(
      failureNotice({
        title: "Couldn't open this chat",
        ...(gone ? { reason: `It isn't on ${computer} anymore.` } : { error }),
      }),
    );
    return;
  }
  useCommandPaletteStore.getState().openArchivedChat({ ...chat, title, branch: null });
}
