import type { OrchestrationQueuedFollowUp } from "@threadlines/contracts";
import { useState } from "react";
import { roomAgentKey, type RoomAgentLabel } from "../../rooms";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { describeQueuedFollowUp } from "./ComposerFollowUpQueue";
import type { RoomAgentRow, RoomAgents } from "./useRoomAgents";

export interface PendingRoomRemoval {
  readonly threadKey: string;
  readonly row: RoomAgentRow;
  readonly messages: ReadonlyArray<OrchestrationQueuedFollowUp>;
}

export function RoomRemovalDialog({
  pending,
  agents,
  labels,
  onClose,
}: {
  pending: PendingRoomRemoval;
  agents: RoomAgents;
  labels: ReadonlyMap<string, RoomAgentLabel> | null;
  onClose: () => void;
}) {
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { row, messages } = pending;
  const others = agents.rows.filter((entry) => entry.id !== row.id);
  const target = others.find((entry) => roomAgentKey(entry.id) === choice);
  const cancel = choice === "cancel";
  const what = messages.length === 1 ? "message" : "messages";
  const confirm = async () => {
    if (busy || (!target && !cancel)) return;
    setBusy(true);
    try {
      await agents.remove(row, {
        messageIds: messages.map((entry) => entry.messageId),
        action: target ? { type: "redirect", participantId: target.id } : { type: "cancel" },
      });
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not remove this agent.");
      setBusy(false);
    }
  };
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle className="pr-6 wrap-anywhere">Remove {row.name}?</DialogTitle>
          <DialogDescription>
            Choose what happens to your{" "}
            {messages.length === 1 ? "queued message" : `${messages.length} queued messages`}.
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="flex flex-col gap-4">
          <ul className="surface-group max-h-36 overflow-y-auto px-3 py-2 text-sm">
            {messages.map((entry) => (
              <li key={entry.messageId} className="line-clamp-2 wrap-anywhere">
                {describeQueuedFollowUp(entry)}
              </li>
            ))}
          </ul>
          <RadioGroup
            aria-label="Queued messages"
            className="gap-0.5"
            value={choice}
            onValueChange={(value) => setChoice(String(value))}
            disabled={busy}
          >
            {others.map((entry) => (
              <label
                key={roomAgentKey(entry.id)}
                className="flex cursor-pointer items-center gap-2.5 rounded-lg p-2 text-sm hover:bg-accent"
              >
                <Radio value={roomAgentKey(entry.id)} />
                <span className="min-w-0 wrap-anywhere">
                  Redirect to {labels?.get(roomAgentKey(entry.id))?.name ?? entry.name}
                </span>
                {entry.isMain ? (
                  <span className="ml-auto text-xs text-muted-foreground">Main</span>
                ) : null}
              </label>
            ))}
            <label className="flex cursor-pointer items-center gap-2.5 rounded-lg p-2 text-sm hover:bg-accent">
              <Radio value="cancel" /> Cancel queued {what}
            </label>
          </RadioGroup>
          {error ? (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <Button type="button" size="sm" variant="outline" onClick={onClose} disabled={busy}>
            Keep agent
          </Button>
          <Button
            type="button"
            size="sm"
            variant="destructive-outline"
            disabled={busy || (!target && !cancel)}
            onClick={() => void confirm()}
          >
            {cancel ? `Remove and cancel ${what}` : target ? "Remove and redirect" : "Remove agent"}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
