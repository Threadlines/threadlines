import {
  MAX_LIVE_SIDE_TURNS,
  MessageId,
  SideTurnId,
  type CommandId,
  type OrchestrationSideTurn,
} from "@threadlines/contracts";
import { FileSearchIcon, HistoryIcon } from "lucide-react";
import { useState } from "react";

import { readEnvironmentApi } from "~/environmentApi";
import { cn, newCommandId, randomUUID } from "~/lib/utils";
import { roomReviewAccess } from "@threadlines/shared/sideTurns";
import { createAgentModelLabeler, roomAgentKey } from "../../rooms";
import { selectThreadByRef, useStore } from "../../store";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
  DialogTrigger,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { Textarea } from "../ui/textarea";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { getPickerModelName } from "./providerIconUtils";
import { deriveSideAnswers, type SideAnswerView } from "./sideAnswers";
import type { RoomAgentRow, RoomAgents } from "./useRoomAgents";

const DEFAULT_REQUEST =
  "Review these changes for bugs, regressions and missing tests. Cite the relevant files and lines.";

function unavailableReason(row: RoomAgentRow, busyId: RoomAgentRow["id"] | undefined) {
  if (row.status === "working") return "Working";
  if (row.id === busyId) return "Waiting on background work";
  if (row.status === "answering") return "Answering";
  if (roomReviewAccess(row.entry?.snapshot)) return null;
  if (!row.entry?.isAvailable || !row.entry.enabled || !row.entry.installed) return "Unavailable";
  if (row.entry.snapshot.auth.status === "unauthenticated") return "Signed out";
  return "Cannot review independently";
}

interface ReviewProps {
  agents: RoomAgents;
  cwd: string | null;
  sideTurns: ReadonlyArray<OrchestrationSideTurn> | undefined;
  voiceActive: boolean;
  onStop: (id: SideTurnId) => void;
}

export function RoomReviewAction(props: ReviewProps) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger
        render={
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="@max-[22rem]/composer-left:w-7 @max-[22rem]/composer-left:px-0"
            aria-label="Review changes"
          />
        }
      >
        <FileSearchIcon aria-hidden="true" />
        <span className="hidden @min-[22rem]/composer-left:inline">Review</span>
      </DialogTrigger>
      {open ? <ReviewDialog {...props} close={() => setOpen(false)} /> : null}
    </Dialog>
  );
}

function ReviewDialog({
  agents,
  cwd,
  sideTurns,
  voiceActive,
  onStop,
  close,
}: ReviewProps & { close: () => void }) {
  const { threadRef } = agents;
  // The composer skips streamed text updates. Only the open dialog subscribes.
  const thread = useStore((state) => selectThreadByRef(state, threadRef));
  const [chosen, setChosen] = useState<string[]>([]);
  const selected = chosen.filter((key) => agents.rows.some((row) => roomAgentKey(row.id) === key));
  const [basis, setBasis] = useState<"uncommitted" | "range">("uncommitted");
  const [base, setBase] = useState("");
  const [request, setRequest] = useState(DEFAULT_REQUEST);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [batch, setBatch] = useState<CommandId | null>(null);
  const batches = [
    ...new Set(
      thread?.messages.flatMap((entry) =>
        entry.role === "user" && entry.reviewInput?.batchId ? [entry.reviewInput.batchId] : [],
      ),
    ),
  ].toReversed();

  if (batch !== null) {
    const index = batches.indexOf(batch);
    const views = thread
      ? deriveSideAnswers({
          // Build timelines for these reviewers only. Replies carry the side turn id.
          messages: thread.messages.filter(
            (message) => message.role === "assistant" || message.reviewInput?.batchId === batch,
          ),
          activities: thread.activities,
          sideTurns: thread.sideTurns,
        })
      : [];
    const first = views[0]?.question;
    const agentsByModel = createAgentModelLabeler(
      { participants: thread?.participants, agentRole: thread?.agentRole },
      agents.rows.flatMap((row) => (row.entry ? [row.entry] : [])),
      (model, entry) => getPickerModelName(model, entry.driverKind),
    );
    return (
      <DialogPopup
        className={cn(views.length === 2 && "max-w-4xl", views.length > 2 && "max-w-6xl")}
      >
        <DialogHeader>
          <DialogTitle>{views.length > 1 ? "Compare reviews" : "Independent review"}</DialogTitle>
          <DialogDescription className="max-h-[22dvh] overflow-y-auto whitespace-pre-wrap wrap-anywhere">
            {first?.text ?? "Starting the review…"}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          {first?.reviewInput ? (
            <p className="mb-4 text-xs text-muted-foreground">
              {first.reviewInput.basis.kind === "range"
                ? `${first.reviewInput.basis.base?.slice(0, 8)} to ${first.reviewInput.basis.head?.slice(0, 8)}`
                : "Uncommitted changes"}{" "}
              · {first.reviewInput.basis.files}{" "}
              {first.reviewInput.basis.files === 1 ? "file" : "files"} ·{" "}
              {new Date(first.reviewInput.basis.capturedAt).toLocaleString()}
              {first.reviewInput.basis.truncated ? " · Diff truncated" : ""}
            </p>
          ) : null}
          <div
            className={cn(
              "grid gap-5",
              views.length === 2 && "md:grid-cols-2",
              views.length > 2 && "lg:grid-cols-3",
            )}
          >
            {views.map((view) => {
              const stamp = view.question.agentModels?.[roomAgentKey(view.participantId)];
              const name = stamp
                ? agentsByModel(view.participantId, stamp).name
                : (agents.rows.find((row) => row.id === view.participantId)?.name ??
                  "Former agent");
              return (
                <ReviewResult
                  key={view.sideTurnId}
                  name={name}
                  view={view}
                  onStop={onStop}
                  cwd={cwd}
                  agents={agents}
                />
              );
            })}
          </div>
        </DialogPanel>
        <DialogFooter>
          {batches.length > 1 ? (
            <div className="mr-auto flex gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!batches[index + 1]}
                onClick={() => setBatch(batches[index + 1]!)}
              >
                Older
              </Button>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={index < 1}
                onClick={() => setBatch(batches[index - 1]!)}
              >
                Newer
              </Button>
            </div>
          ) : null}
          <Button type="button" variant="outline" size="sm" onClick={() => setBatch(null)}>
            New review
          </Button>
          <Button type="button" size="sm" onClick={close}>
            Done
          </Button>
        </DialogFooter>
      </DialogPopup>
    );
  }

  const capacity = Math.max(0, MAX_LIVE_SIDE_TURNS - (sideTurns?.length ?? 0));
  const reviewers = agents.rows.filter((row) => selected.includes(roomAgentKey(row.id)));
  const session = thread?.session;
  const busyId =
    session?.activeTurnId != null ||
    (session?.awaitedBackgroundTaskCount ?? session?.pendingBackgroundTaskCount ?? 0) > 0
      ? (session?.participantId ?? null)
      : undefined;
  const unavailable = reviewers.some((row) => unavailableReason(row, busyId));
  const blocked = voiceActive
    ? "Stop voice to start a review."
    : capacity === 0
      ? "Wait for a side answer to finish."
      : unavailable
        ? "A selected reviewer is no longer available. Check your selection."
        : selected.length > capacity
          ? `Only ${capacity} more can review right now.`
          : null;
  const start = async () => {
    if (starting || blocked || !reviewers.length) return;
    setStarting(true);
    setError(null);
    try {
      const api = readEnvironmentApi(threadRef.environmentId);
      if (!api) throw new Error("This computer is not connected.");
      const commandId = newCommandId();
      await api.orchestration.dispatchCommand({
        type: "thread.review.start",
        commandId,
        threadId: threadRef.threadId,
        request: request.trim(),
        ...(basis === "range" ? { base: base.trim() } : {}),
        reviewers: reviewers.map((row) => ({
          participantId: row.id,
          modelSelection: row.modelSelection,
          messageId: MessageId.make(randomUUID()),
          sideTurnId: SideTurnId.make(randomUUID()),
        })),
        createdAt: new Date().toISOString(),
      });
      setChosen([]);
      setBatch(commandId);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not start the review.");
    } finally {
      setStarting(false);
    }
  };

  return (
    <DialogPopup>
      <DialogHeader>
        <DialogTitle>Review changes</DialogTitle>
        <DialogDescription>
          Reviewers get the same diff and request. They can't see the room conversation or edit
          files.
        </DialogDescription>
      </DialogHeader>
      <DialogPanel className="flex flex-col gap-4">
        <fieldset className="space-y-2" disabled={starting}>
          <legend className="text-sm font-medium">
            Reviewers
            {capacity > 0 && capacity < agents.rows.length ? (
              <span className="font-normal text-muted-foreground"> · Choose up to {capacity}</span>
            ) : null}
          </legend>
          <div className="surface-group">
            {agents.rows.map((row) => {
              const key = roomAgentKey(row.id);
              const checked = selected.includes(key);
              const reason = unavailableReason(row, busyId);
              const access = roomReviewAccess(row.entry?.snapshot);
              const disabled =
                starting || (!checked && (reason !== null || selected.length >= capacity));
              return (
                <label
                  key={key}
                  className={cn(
                    "flex items-center gap-2.5 rounded-lg px-3 py-2.5 text-sm",
                    disabled ? "text-muted-foreground" : "cursor-pointer hover:bg-accent",
                  )}
                >
                  <Checkbox
                    checked={checked}
                    disabled={disabled}
                    aria-label={row.name}
                    onCheckedChange={(next) =>
                      setChosen(next ? [...selected, key] : selected.filter((id) => id !== key))
                    }
                  />
                  {row.entry ? (
                    <ProviderInstanceIcon
                      instanceId={row.entry.instanceId}
                      driverKind={row.entry.driverKind}
                      displayName={row.entry.displayName}
                      accentColor={row.entry.accentColor}
                      className="size-4 shrink-0"
                      iconClassName="size-4"
                    />
                  ) : null}
                  <span className="min-w-0 wrap-anywhere">
                    {row.name}
                    {row.isMain ? (
                      <span className="text-xs text-muted-foreground"> · Main</span>
                    ) : null}
                  </span>
                  <span className="ml-auto shrink-0 text-right text-xs text-muted-foreground max-w-[45%]">
                    {reason ?? (access === "snapshot" ? "Diff only" : "Can read checkout")}
                  </span>
                </label>
              );
            })}
          </div>
        </fieldset>
        <div className="flex flex-col gap-2">
          <span className="text-sm font-medium">Changes</span>
          <SegmentedControl
            aria-label="Changes to review"
            value={basis}
            onValueChange={setBasis}
            disabled={starting}
          >
            <SegmentedControlItem value="uncommitted">Uncommitted</SegmentedControlItem>
            <SegmentedControlItem value="range">Compare to HEAD</SegmentedControlItem>
          </SegmentedControl>
          {basis === "range" ? (
            <Input
              aria-label="Base branch, tag or commit"
              placeholder="Base branch, tag or commit"
              value={base}
              onChange={(event) => setBase(event.target.value)}
              disabled={starting}
            />
          ) : null}
        </div>
        <label className="flex flex-col gap-2 text-sm font-medium">
          Review request
          <Textarea
            value={request}
            placeholder="What should the reviewers check?"
            className="font-normal"
            disabled={starting}
            onChange={(event) => setRequest(event.target.value)}
          />
        </label>
        {blocked || error ? (
          <p role="alert" className="text-sm text-destructive wrap-anywhere">
            {blocked ?? error}
          </p>
        ) : null}
      </DialogPanel>
      <DialogFooter>
        {batches[0] ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="sm:mr-auto"
            disabled={starting}
            onClick={() => setBatch(batches[0]!)}
          >
            <HistoryIcon aria-hidden="true" />
            Past reviews
          </Button>
        ) : null}
        <Button type="button" variant="outline" size="sm" onClick={close}>
          {starting ? "Close" : "Cancel"}
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={
            starting ||
            Boolean(blocked) ||
            selected.length === 0 ||
            !request.trim() ||
            (basis === "range" && !base.trim())
          }
          onClick={() => void start()}
        >
          {starting
            ? "Starting…"
            : selected.length > 1
              ? `Start ${selected.length} reviews`
              : "Start review"}
        </Button>
      </DialogFooter>
    </DialogPopup>
  );
}

function ReviewResult({
  name,
  view,
  onStop,
  agents,
  cwd,
}: {
  name: string;
  view: SideAnswerView;
  onStop: (id: SideTurnId) => void;
  agents: RoomAgents;
  cwd: string | null;
}) {
  return (
    <section className="min-w-0" aria-label={name}>
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="text-sm font-medium wrap-anywhere">{name}</h3>
        {view.state === "answering" ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            aria-label={`Stop review by ${name}`}
            onClick={() => onStop(view.sideTurnId)}
          >
            Stop
          </Button>
        ) : null}
      </div>
      {view.state !== "answered" ? (
        <p role="status" className="mb-2 text-sm text-muted-foreground wrap-anywhere">
          {view.error ??
            (view.state === "answering"
              ? "Reviewing…"
              : view.state === "stopping"
                ? "Stopping…"
                : "Stopped")}
        </p>
      ) : null}
      {view.answer ? (
        <div className="max-w-full lg:max-h-[52dvh] lg:overflow-auto">
          <ChatMarkdown
            text={view.answer.text}
            cwd={cwd ?? undefined}
            isStreaming={Boolean(view.answer.streaming)}
            threadId={agents.threadRef.threadId}
            environmentId={agents.threadRef.environmentId}
          />
        </div>
      ) : null}
    </section>
  );
}
