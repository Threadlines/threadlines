import { useState } from "react";
import {
  type EnvironmentId,
  type FleetIdleTarget,
  type FleetIdleUpdate,
  hasPendingIdleUpdate,
} from "@threadlines/contracts";
import { formatProviderList } from "../ProviderUpdateLaunchNotification.logic";
import { SettingsRow } from "../settings/settingsLayout";
import { Button } from "../ui/button";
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
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { useDesktopCommand } from "./fleetDesktopUpdates";

type Computer = { id: EnvironmentId; label: string };

function program(target: FleetIdleTarget) {
  return target.kind === "app" ? "Threadlines" : formatProviderList([{ driver: target.provider }]);
}

export function idleSummary(update: FleetIdleUpdate) {
  const name = `${program(update.target)} ${update.target.version}`;
  return update.phase === "installing" ? `Installing ${name}` : `${name} when idle`;
}

const durations = { "1": 1, "4": 4, "8": 8 } as const;

export function IdleUpdateButton({
  id,
  label,
  target,
  nightly = false,
  size,
  onSchedule,
}: Computer & {
  target: FleetIdleTarget;
  nightly?: boolean;
  size?: "xs";
  /** The request is on its way: a dialog this button sits in can close. */
  onSchedule?: () => void;
}) {
  const [offer, setOffer] = useState<FleetIdleTarget | null>(null);
  const [duration, setDuration] = useState<keyof typeof durations>("1");
  const action = useDesktopCommand(id, label);
  const app = target.kind === "app";
  const name = program(target);
  // Close the review if a new version or a different instance replaces it.
  const reviewing =
    offer &&
    offer.currentVersion === target.currentVersion &&
    offer.version === target.version &&
    (offer.kind === "app"
      ? target.kind === "app" && offer.offerId === target.offerId
      : target.kind === "agent" &&
        offer.provider === target.provider &&
        offer.instanceId === target.instanceId);
  if (offer && !reviewing) setOffer(null);
  return (
    <>
      <Button
        size={size}
        variant="outline"
        aria-label={`Update ${name} when idle`}
        disabled={action.isPending}
        onClick={() => {
          setDuration("1");
          setOffer(target);
        }}
      >
        Update when idle
      </Button>
      {reviewing ? (
        <Dialog
          open
          onOpenChange={(open) => {
            if (!open) setOffer(null);
          }}
        >
          <DialogPopup data-testid="idle-update-review">
            <DialogHeader>
              <DialogTitle>
                Update {name} when {label} is idle?
              </DialogTitle>
              <DialogDescription>
                {label} will install {name} {offer.version}
                {nightly ? " (nightly)" : ""} after 30 seconds without active work in Threadlines.
                {app
                  ? " Threadlines will restart, close its terminals and briefly disconnect."
                  : ""}
              </DialogDescription>
            </DialogHeader>
            <DialogPanel className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <span className="text-sm font-medium">Request expires in</span>
                <SegmentedControl<keyof typeof durations>
                  aria-label="Request expires in"
                  value={duration}
                  onValueChange={setDuration}
                >
                  <SegmentedControlItem value="1">1 hour</SegmentedControlItem>
                  <SegmentedControlItem value="4">4 hours</SegmentedControlItem>
                  <SegmentedControlItem value="8">8 hours</SegmentedControlItem>
                </SegmentedControl>
              </div>
              <p className="text-[13px] leading-5 text-muted-foreground">
                You can close Fleet or cancel before installation starts. Restarting the Threadlines
                server on {label} clears the request.
              </p>
            </DialogPanel>
            <DialogFooter>
              <DialogClose render={<Button variant="outline" />}>Cancel</DialogClose>
              <Button
                disabled={action.isPending}
                onClick={() => {
                  setOffer(null);
                  action.mutate({
                    command: { action: "schedule", target: offer, hours: durations[duration] },
                  });
                  onSchedule?.();
                }}
              >
                {app ? "Schedule update and restart" : "Schedule update"}
              </Button>
            </DialogFooter>
          </DialogPopup>
        </Dialog>
      ) : null}
    </>
  );
}

export function IdleUpdateRow({ id, label, update }: Computer & { update: FleetIdleUpdate }) {
  const action = useDesktopCommand(id, label);
  const expires = new Date(update.expiresAt).toLocaleString(undefined, {
    hour: "numeric",
    minute: "2-digit",
    month: "short",
    day: "numeric",
  });
  const notes = {
    waiting: `Waiting for ${update.waitingFor || "30 seconds without active work"}. Expires ${expires}.`,
    downloading: `Waiting for ${update.waitingFor || "the download"}. Expires ${expires}.`,
    installing:
      update.target.kind === "app"
        ? "Waiting for Threadlines to restart."
        : "The update has started.",
    expired: "The request expired before installation started.",
    revoked: "The device that requested this update no longer has permission.",
    changed: "The release changed. Review the available version again.",
    failed: "Couldn't confirm the scheduled update. Check the installed version.",
    updated: "The scheduled update finished.",
  };
  return (
    <SettingsRow
      data-testid="idle-update"
      title={
        hasPendingIdleUpdate(update)
          ? idleSummary(update)
          : `${program(update.target)} ${update.target.version}`
      }
      description={<span aria-live="polite">{notes[update.phase]}</span>}
      control={
        update.canCancel ? (
          <Button
            size="xs"
            variant="outline"
            disabled={action.isPending}
            onClick={() =>
              action.mutate({ command: { action: "cancelIdle", requestId: update.requestId } })
            }
          >
            Cancel update
          </Button>
        ) : null
      }
    />
  );
}
