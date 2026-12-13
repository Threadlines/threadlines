/** Follow-ups belong to one completed reply. Only local lookup labels can send immediately. */
import { PencilLineIcon, SendIcon } from "lucide-react";
import { useRef } from "react";
import { Button } from "../ui/button";
import type { LookupPrompt, ReplyPrompts } from "@threadlines/shared/replyPrompts";

export function ReplyPromptButtons({
  prompts,
  onSend,
  onDraft,
}: {
  prompts: ReplyPrompts;
  onSend: (prompt: LookupPrompt) => void;
  onDraft: (prompt: string) => void;
}) {
  const heldDraft = useRef<string | null>(null);
  return (
    <div
      className="mt-2 flex flex-wrap items-center gap-2"
      role="group"
      aria-label="Follow-up prompts"
    >
      {prompts.send.map((text) => (
        <Button
          key={text}
          type="button"
          variant="outline"
          size="sm"
          tooltip="Send this message"
          onClick={() => onSend(text)}
        >
          <SendIcon aria-hidden="true" />
          {text}
        </Button>
      ))}
      {prompts.draft.map((text) => (
        <Button
          key={text}
          type="button"
          variant="outline"
          size="sm"
          className="h-auto min-h-9 max-w-full whitespace-normal py-1 text-left sm:h-auto sm:min-h-7"
          tooltip="Put this suggestion in the message box to edit"
          // Moving focus on keydown lets a held Enter submit the new draft.
          // Wait for release, like a native button activated with Space.
          onKeyDown={(event) => {
            if (event.key !== "Enter") return;
            event.preventDefault();
            event.stopPropagation();
            if (!event.repeat) heldDraft.current = text;
          }}
          onBlur={() => {
            heldDraft.current = null;
          }}
          onKeyUp={(event) => {
            if (event.key !== "Enter" || heldDraft.current !== text) return;
            event.preventDefault();
            event.stopPropagation();
            heldDraft.current = null;
            onDraft(text);
          }}
          onClick={() => onDraft(text)}
        >
          <PencilLineIcon aria-hidden="true" />
          <span className="min-w-0 [overflow-wrap:anywhere]">Draft “{text}”</span>
        </Button>
      ))}
    </div>
  );
}
