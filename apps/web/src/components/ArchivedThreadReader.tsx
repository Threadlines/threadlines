import { isChatReadAnswerMessage } from "@threadlines/shared/chatReads";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowLeftIcon, XIcon } from "lucide-react";
import { useEffect } from "react";

import { readEnvironmentApi } from "../environmentApi";
import { useThreadActions } from "../hooks/useThreadActions";
import { LinkifiedText } from "../lib/linkifiedText";
import {
  findSearchTextHighlightSpans,
  sliceSearchTextHighlightSegments,
} from "../lib/searchTextHighlight";
import type { ArchivedThreadTarget } from "../commandPaletteStore";
import { selectSidebarThreadSummaryByRef, useStore } from "../store";
import { buildThreadRouteParams } from "../threadRoutes";
import { Button } from "./ui/button";
import { CommandDialogPopup } from "./ui/commandDialog";

function revealMatch(target: HTMLDivElement | null) {
  if (target) (target.querySelector("mark") ?? target).scrollIntoView({ block: "center" });
}

export function ArchivedThreadReader({
  thread,
  query,
  onBack,
  onClose,
}: {
  thread: ArchivedThreadTarget;
  query: string;
  /** Null when no results led here: it only closes. */
  onBack: (() => void) | null;
  onClose: () => void;
}) {
  const { environmentId, threadId } = thread;
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { unarchiveThread } = useThreadActions();
  const active = useStore(
    (state) => selectSidebarThreadSummaryByRef(state, thread)?.archivedAt === null,
  );
  const conversation = useQuery({
    queryKey: ["orchestration", "archived-thread", environmentId, threadId],
    queryFn: async () => {
      const api = readEnvironmentApi(environmentId);
      if (!api) throw new Error("This computer is unavailable.");
      return api.orchestration.readArchivedThread({ threadId });
    },
    retry: false,
    gcTime: 0,
  });
  const resume = useMutation({
    mutationFn: async () => {
      if (!readEnvironmentApi(environmentId)) throw new Error("This computer is unavailable.");
      await unarchiveThread(thread);
      void queryClient.invalidateQueries({ queryKey: ["orchestration", "thread-search"] });
    },
  });
  // The command can finish before the shell lists the thread. Until then
  // the chat route treats it as missing and redirects home.
  useEffect(() => {
    if (!resume.isSuccess || !active) return;
    onClose();
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(thread) });
  }, [active, resume.isSuccess, navigate, thread, onClose]);

  return (
    <CommandDialogPopup
      aria-label="Archived thread"
      className="max-w-3xl"
      onBackdropPointerDown={onClose}
    >
      <div className="flex shrink-0 items-center gap-2 px-4 py-3 select-none">
        <Button
          autoFocus
          variant="ghost"
          size="icon-sm"
          aria-label={onBack ? "Back to results" : "Close"}
          tooltip={onBack ? "Back to results" : "Close"}
          onClick={onBack ?? onClose}
        >
          {onBack ? <ArrowLeftIcon /> : <XIcon />}
        </Button>
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-sm font-medium">{thread.title}</h2>
          <p className="truncate text-xs text-muted-foreground">
            {["Archived", thread.branch].filter(Boolean).join(" · ")}
          </p>
        </div>
        <Button
          variant="ghost"
          size="sm"
          disabled={!conversation.data || resume.isPending || resume.isSuccess}
          onClick={() => resume.mutate()}
        >
          {resume.isSuccess ? "Opening…" : resume.isPending ? "Unarchiving…" : "Unarchive"}
        </Button>
      </div>
      {resume.isError && (
        <p role="alert" className="px-5 pb-2 text-sm text-destructive">
          Couldn't unarchive this thread. Try again.
        </p>
      )}
      <div className="min-h-0 space-y-5 overflow-y-auto overscroll-contain px-6 pt-2 pb-6 text-sm leading-relaxed">
        {conversation.isPending ? (
          <p>Loading messages…</p>
        ) : conversation.isError ? (
          <div role="alert" className="flex items-center justify-between gap-2">
            Couldn't read this archived thread.
            <Button size="sm" variant="outline" onClick={() => void conversation.refetch()}>
              Retry
            </Button>
          </div>
        ) : conversation.data.messages.length === 0 ? (
          <p>No messages yet.</p>
        ) : (
          conversation.data.messages.map((message) => {
            const selected = message.id === thread.message?.messageId;
            const highlightSpans = selected
              ? findSearchTextHighlightSpans(message.text, query)
              : [];
            return (
              <div key={message.id} ref={selected ? revealMatch : undefined}>
                <p className="mb-1 text-xs font-medium text-muted-foreground">
                  {isChatReadAnswerMessage(message.id)
                    ? "Threadlines"
                    : { user: "You", assistant: "Assistant", system: "System" }[message.role]}
                </p>
                <div className="whitespace-pre-wrap wrap-anywhere select-text">
                  <LinkifiedText
                    text={message.text}
                    threadRef={null}
                    renderText={
                      highlightSpans.length > 0
                        ? (segmentText, segmentStart) =>
                            sliceSearchTextHighlightSegments(
                              message.text,
                              highlightSpans,
                              segmentStart,
                              segmentStart + segmentText.length,
                            ).map((segment) =>
                              segment.highlighted ? (
                                <mark key={segment.start} className="thread-search-palette-match">
                                  {segment.text}
                                </mark>
                              ) : (
                                segment.text
                              ),
                            )
                        : undefined
                    }
                  />
                </div>
                {message.attachments?.map((file) => (
                  <p key={file.id} className="truncate text-muted-foreground">
                    {file.name}
                  </p>
                ))}
              </div>
            );
          })
        )}
      </div>
    </CommandDialogPopup>
  );
}
