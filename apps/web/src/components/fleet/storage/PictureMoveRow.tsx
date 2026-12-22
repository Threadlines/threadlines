import type { StoragePictureMove } from "@threadlines/contracts";
import { type ReactNode, useId, useState } from "react";

import { cn } from "../../../lib/utils";
import { CopyButton } from "../../CopyButton";
import { SETTINGS_GROUP_ROW_CLASS } from "../../settings/settingsLayout";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { Spinner } from "../../ui/spinner";
import { describeFreed, formatStorageSize } from "./storage.logic";
import { STORAGE_SIZE_CLASS } from "./StorageBreakdown";
import { WaitingButton } from "./StorageItems";
import type { StorageActions } from "./useComputerStorage";

/** What stands on the right: how far it is, what came free, or what should. */
function MoveOutcome({ move }: { readonly move: StoragePictureMove }): ReactNode {
  if (move.phase === "moving") {
    return (
      <span className="flex items-center gap-1.5 text-muted-foreground">
        <Spinner aria-hidden="true" role="presentation" className="size-3.5" />
        {move.progress === undefined ? null : (
          <span className={STORAGE_SIZE_CLASS} data-testid="storage-picture-move-progress">
            {move.progress.done.toLocaleString()} of {move.progress.total.toLocaleString()}
          </span>
        )}
      </span>
    );
  }
  if (move.bytes === null || move.bytes === 0) return null;
  return move.phase === "done" ? (
    <span className="text-[12.5px] leading-[18px] whitespace-nowrap text-success-foreground">
      {describeFreed(move.bytes)}
    </span>
  ) : (
    <span className={cn(STORAGE_SIZE_CLASS, "text-foreground")}>
      at least {formatStorageSize(move.bytes)}
    </span>
  );
}

/**
 * Shrinking Threadlines' own database (docs/design/picture-storage.md). The
 * server writes the words, because only it knows what the next step is on that
 * computer. Unlike the rows around it, it goes on after this page closes and
 * can be stopped.
 */
export function PictureMoveRow({
  move,
  label,
  actions,
}: {
  readonly move: StoragePictureMove;
  readonly label: string;
  readonly actions: StorageActions;
}) {
  const [sending, setSending] = useState(false);
  // Kept while the dialog closes, so its words don't vanish before it does.
  const [question, setQuestion] = useState({ title: "", text: "" });
  const [asked, setAsked] = useState(false);
  const detailId = useId();
  const { action } = move;

  const send = async (request: "start" | "stop") => {
    setSending(true);
    await actions.movePictures(request);
    setSending(false);
  };
  const press = () => {
    if (action?.confirm === undefined) {
      void send("start");
      return;
    }
    setQuestion(action.confirm);
    setAsked(true);
  };

  let button: ReactNode = null;
  if (move.phase === "moving") {
    button = (
      <WaitingButton
        size="xs"
        variant="outline"
        className="min-w-16 shrink-0"
        aria-label={`Stop shrinking the ${move.title}`}
        waiting={sending}
        onClick={() => void send("stop")}
      >
        Stop
      </WaitingButton>
    );
  } else if (action !== undefined) {
    button = (
      <WaitingButton
        size="xs"
        variant="outline"
        className="min-w-16 shrink-0"
        aria-label={
          // Starts with the button's own words, for voice control.
          move.phase === "ready"
            ? `${action.label} the ${move.title}`
            : move.phase === "stopped"
              ? `${action.label} shrinking the ${move.title}`
              : `${action.label} to shrink the ${move.title}`
        }
        aria-describedby={detailId}
        disabled={move.blocked !== undefined}
        waiting={sending}
        onClick={press}
      >
        {action.label}
      </WaitingButton>
    );
  } else if (move.command !== undefined) {
    button = <CopyButton value={move.command} label="Copy the command" />;
  }

  return (
    <div
      className={cn(
        SETTINGS_GROUP_ROW_CLASS,
        "flex flex-col gap-2 px-3.5 py-2.5 sm:flex-row sm:items-center sm:gap-2.5",
      )}
      data-testid="storage-picture-move"
      data-phase={move.phase}
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-[13.5px] leading-[19px] font-medium text-foreground">{move.title}</p>
        <div id={detailId} className="text-[12.5px] leading-[18px] text-muted-foreground">
          {/* Read out as the job moves on. The count changes too often for that. */}
          <p role="status" className={cn(move.phase === "failed" && "text-destructive-foreground")}>
            {move.detail}
          </p>
          {move.blocked === undefined ? null : <p className="text-foreground">{move.blocked}</p>}
          {move.command === undefined ? null : (
            <code className="block pt-0.5 font-mono text-[11.5px] leading-[17px] wrap-anywhere text-foreground select-text">
              {move.command}
            </code>
          )}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-2.5 self-end sm:self-auto">
        <MoveOutcome move={move} />
        {button}
      </div>

      <AlertDialog
        open={asked && action?.confirm !== undefined}
        onOpenChange={(next) => !next && setAsked(false)}
      >
        <AlertDialogPopup data-testid="storage-picture-move-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>{question.title}</AlertDialogTitle>
            <AlertDialogDescription>
              On {label}. {question.text}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
            <Button
              onClick={() => {
                setAsked(false);
                void send("start");
              }}
            >
              {action?.label ?? "Shrink"}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </div>
  );
}
