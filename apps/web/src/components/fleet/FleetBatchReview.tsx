import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { EnvironmentId, FleetUpdateStatus } from "@threadlines/contracts";
import { useState } from "react";
import { randomUUIDv4Sync } from "@threadlines/shared/uuid";

import { nextPlaceArrivalHash } from "../../placeArrival";
import {
  SettingsGroup,
  SettingsRow,
  SettingsSection,
  SETTINGS_GROUP_ROW_CLASS,
} from "../settings/settingsLayout";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogHeader,
  DialogDescription,
  DialogTitle,
  DialogPanel,
  DialogPopup,
  DialogFooter,
  DialogClose,
} from "../ui/dialog";
import {
  batchKey,
  previewComputer,
  restartOutcome,
  type BatchComputer,
  type BatchResult,
  type BatchTarget,
} from "./fleetBatch.logic";
import { batchConnection, type useFleetBatch } from "./useFleetBatch";

type Batch = ReturnType<typeof useFleetBatch>;
export function FleetBatchReview({
  computers,
  primary,
  retry,
  onClose,
  start,
}: {
  computers: BatchComputer[];
  primary: EnvironmentId;
  retry?: BatchResult | undefined;
  onClose: () => void;
  start: Batch["start"];
}) {
  // Freeze the list until the user closes this review. No new host, version
  // or agent can silently join while the user is reading it.
  const [review] = useState(() => ({
    id: randomUUIDv4Sync(),
    primary,
    computers: computers
      .filter((host) => !retry || host.id === retry.id)
      .sort((a, b) => Number(a.id === primary) - Number(b.id === primary)),
  }));
  const query = useQuery({
    queryKey: ["fleet-batch-review", review.id],
    queryFn: () =>
      Promise.all(review.computers.map((host) => previewComputer(host, batchConnection, retry))),
    retry: false,
    networkMode: "always",
    staleTime: Infinity,
    gcTime: 0,
  });
  const [choices, setChoices] = useState<Map<string, boolean>>(() => new Map());
  const toggle = (host: BatchTarget, keys: string[], include: boolean) => {
    setChoices((old) => {
      const next = new Map(old);
      for (const key of keys) {
        const id = batchKey({ id: host.id, key });
        next.set(id, include);
      }
      return next;
    });
  };
  const selected = (host: BatchTarget, item: BatchTarget["items"][number]) =>
    choices.get(batchKey({ id: host.id, key: item.key })) ??
    !(item.kind === "agent" && item.candidate.community);
  const targets = (query.data ?? [])
    .map((host) => ({ ...host, items: host.items.filter((item) => selected(host, item)) }))
    .filter((host) => host.items.length);
  const restarts = targets.filter((host) => host.items.some((item) => item.kind === "app"));
  const idle = query.data?.filter((host) => host.items.length) ?? [];
  const skipped = query.data?.filter((host) => !host.items.length) ?? [];
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogPopup data-testid="fleet-batch-review">
        <DialogHeader>
          <DialogTitle>
            {retry ? `Retry ${retry.name} on ${retry.label}?` : "Update idle computers"}
          </DialogTitle>
          <DialogDescription>
            {query.isPending
              ? "Checking each computer for active work..."
              : query.isError
                ? "Couldn't check the computers. Close and try again."
                : !idle.length
                  ? "No updates are ready to run."
                  : "Fleet checks for new work before each update and skips busy computers."}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          {idle.length > 0 ? (
            <SettingsGroup>
              {idle.map((host) => {
                const count = host.items.filter((item) => selected(host, item)).length;
                const hostId = `batch-${review.id}-${host.id}`;
                return (
                  <div className={SETTINGS_GROUP_ROW_CLASS} key={host.id}>
                    <label className="flex cursor-pointer items-center gap-2.5 px-3.5 pt-3 pb-1.5 text-sm font-semibold">
                      <Checkbox
                        id={hostId}
                        aria-label={host.label}
                        checked={count === host.items.length}
                        indeterminate={count > 0 && count < host.items.length}
                        onCheckedChange={(included) =>
                          toggle(
                            host,
                            host.items.map((item) => item.key),
                            included,
                          )
                        }
                      />
                      <span className="min-w-0 flex-1 wrap-anywhere">{host.label}</span>
                      {host.id === primary && idle.length > 1 ? (
                        <span className="text-xs font-normal text-muted-foreground">
                          This computer runs last
                        </span>
                      ) : null}
                    </label>
                    <div className="px-3.5 pb-2.5">
                      {host.items.map((item) => {
                        const title = (
                          <span className="min-w-0 flex-1 wrap-anywhere">
                            {item.name} {item.current ? `${item.current} to ` : ""}
                            {item.version}
                            {item.kind === "app" && item.channel === "nightly" ? " (nightly)" : ""}
                            {item.kind === "agent" && item.candidate.community
                              ? " (unreviewed community update)"
                              : ""}
                          </span>
                        );
                        return (
                          <label
                            key={item.key}
                            htmlFor={host.items.length === 1 ? hostId : undefined}
                            className="flex cursor-pointer items-center gap-2.5 py-1 ps-7 text-xs text-muted-foreground"
                          >
                            {host.items.length > 1 ? (
                              <Checkbox
                                aria-label={`${item.name} on ${host.label}`}
                                checked={selected(host, item)}
                                onCheckedChange={(included) => toggle(host, [item.key], included)}
                              />
                            ) : null}
                            {title}
                            {item.kind === "app" ? (
                              <span className="shrink-0">Restart required</span>
                            ) : null}
                          </label>
                        );
                      })}
                      {host.notes.length ? (
                        <p className="ps-7 pt-1 text-xs text-muted-foreground">
                          {host.notes.join(" ")}
                        </p>
                      ) : null}
                    </div>
                  </div>
                );
              })}
            </SettingsGroup>
          ) : null}
          {skipped.length > 0 ? (
            <div className="space-y-1 text-xs text-muted-foreground">
              <h3 className="font-semibold text-foreground">Skipped</h3>
              {skipped.map((host) => (
                <p key={host.id} className="wrap-anywhere">
                  <span className="font-medium text-foreground">{host.label}</span> ·{" "}
                  {host.notes.join(" ")}
                </p>
              ))}
            </div>
          ) : null}
          {restarts.length > 0 ? (
            <p className="text-[13px] leading-5 text-muted-foreground">
              Threadlines will restart on{" "}
              {restarts.length === 1 ? restarts[0]!.label : `${restarts.length} computers`}, closing
              terminals and briefly disconnecting. Fleet waits for each computer to return before
              continuing.
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose render={<Button variant="outline" />}>
            {idle.length ? "Cancel" : "Close"}
          </DialogClose>
          {idle.length ? (
            <Button
              disabled={!targets.length || review.primary !== primary}
              onClick={() => {
                start(targets, retry);
                onClose();
              }}
            >
              {restarts.length ? "Update and restart" : "Update agents"}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

const phaseText = {
  queued: "Waiting",
  downloading: "Downloading...",
  staged: "Downloaded",
  installing: "Updating...",
  restarting: "Waiting for restart...",
  verified: "Updated",
  failed: "Update failed",
  skipped: "Skipped",
  unconfirmed: "Couldn't confirm the update",
};

export function FleetBatchProgress({
  batch,
  statusFor,
  onRetry,
}: {
  batch: Batch;
  statusFor: (id: EnvironmentId) => FleetUpdateStatus | null | undefined;
  onRetry: (item: BatchResult) => void;
}) {
  const { active, stopping, rows } = batch.progress;
  const navigate = useNavigate();
  return (
    <SettingsSection
      className="mt-5"
      data-testid="fleet-batch-progress"
      title={
        active ? (stopping ? "Stopping after this step" : "Updating computers") : "Update results"
      }
      headerAction={
        active ? (
          <Button size="xs" variant="ghost" disabled={stopping} onClick={batch.stop}>
            Stop batch
          </Button>
        ) : (
          <Button size="xs" variant="ghost" onClick={batch.dismiss}>
            Dismiss
          </Button>
        )
      }
    >
      {rows.map((row) => {
        const status = statusFor(row.id);
        const reconciled =
          row.phase === "unconfirmed" && row.requestId && status
            ? restartOutcome(row, status)
            : null;
        const phase = reconciled ?? row.phase;
        return (
          <SettingsRow
            key={batchKey(row)}
            title={`${row.label} · ${row.name} ${row.version}`}
            description={
              <span aria-live="polite">
                {phaseText[phase]}
                {row.detail && !reconciled ? `. ${row.detail}` : ""}
              </span>
            }
            control={
              !active && phase === "failed" ? (
                <Button size="xs" variant="outline" onClick={() => onRetry(row)}>
                  Retry
                </Button>
              ) : !active && (phase === "skipped" || phase === "unconfirmed") ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void navigate({
                      to: "/fleet/$environmentId",
                      params: { environmentId: row.id },
                      hash: nextPlaceArrivalHash("fleet.software"),
                    })
                  }
                >
                  Review computer
                </Button>
              ) : null
            }
          />
        );
      })}
    </SettingsSection>
  );
}
