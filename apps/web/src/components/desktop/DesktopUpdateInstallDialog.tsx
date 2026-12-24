import type { DesktopUpdateState } from "@threadlines/contracts";
import { TriangleAlert } from "lucide-react";
import { useState } from "react";

import { useSettings } from "../../hooks/useSettings";
import {
  resolveDesktopUpdateInstallConfirmation,
  useDesktopUpdateInstallConfirmationRequest,
} from "../../lib/desktopUpdateInstallConfirmation";
import { useDesktopUpdateState } from "../../lib/desktopUpdateReactQuery";
import { formatTimeWithDay } from "../../timestampFormat";
import { fullVersionLabel } from "../desktopUpdate.logic";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { RestartWorkWarning, useLocalWorkAtRisk } from "./RestartWorkWarning";
import {
  useRestartWhenAgentsFinish,
  useWatchRestartWhenAgentsFinish,
} from "./restartWhenAgentsFinish";
import { restartsWhen } from "./waitingRestart";

type RestartWhenAgentsFinish = ReturnType<typeof useRestartWhenAgentsFinish>;

function DesktopUpdateInstallDialogBody({
  version,
  whenAgentsFinish,
  onConfirm,
  onClose,
}: {
  version: string | null;
  whenAgentsFinish: RestartWhenAgentsFinish;
  onConfirm: () => void;
  onClose: () => void;
}) {
  // Only this computer's threads and terminals count; the restart leaves
  // other computers' work alone.
  const work = useLocalWorkAtRisk();
  const timestampFormat = useSettings((settings) => settings.timestampFormat);
  const hasRunningSessions = work.count > 0;
  const { waiting } = whenAgentsFinish;
  // With only terminals running there is nothing that finishes by itself.
  const schedule = work.agentCount > 0 ? whenAgentsFinish.schedule : null;
  const canSchedule = schedule !== null && !whenAgentsFinish.isPending;
  const versionLabel = version ? (
    <code className="text-foreground/90">{fullVersionLabel(version)}</code>
  ) : (
    "the downloaded update"
  );

  if (waiting) {
    const quietTime = waiting.stopTerminals
      ? "30 seconds with no agent work"
      : "30 seconds with no work running";
    return (
      <>
        <AlertDialogHeader>
          <AlertDialogTitle>Restarting {restartsWhen(waiting)}</AlertDialogTitle>
          <AlertDialogDescription>
            Threadlines will restart to install {versionLabel} after {quietTime}. Waiting for{" "}
            {waiting.waitingFor || quietTime}. After{" "}
            {formatTimeWithDay(
              new Date(waiting.expiresAt).toISOString(),
              Date.now(),
              timestampFormat,
            )}
            , Threadlines won't restart on its own.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <Button
            onClick={onConfirm}
            variant={hasRunningSessions ? "destructive-outline" : "outline"}
          >
            Restart now
          </Button>
          {waiting.canCancel ? (
            <Button
              variant="outline"
              onClick={() => {
                whenAgentsFinish.cancel();
                onClose();
              }}
            >
              Don't restart
            </Button>
          ) : null}
          <AlertDialogClose render={<Button data-alert-dialog-primary-action="true" />}>
            Keep waiting
          </AlertDialogClose>
        </AlertDialogFooter>
      </>
    );
  }

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle className="flex items-center gap-2">
          {hasRunningSessions ? <TriangleAlert aria-hidden className="text-destructive" /> : null}
          Install update and restart?
        </AlertDialogTitle>
        <AlertDialogDescription>
          Threadlines will close to install {versionLabel} and reopen when it's done.{" "}
          <RestartWorkWarning work={work} sayWhenIdle />
          {schedule && work.terminalCommands.length > 0
            ? " Restarting when agents finish will still stop terminal commands."
            : null}
        </AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        {/* With work in flight, Enter must not be the key that kills it: the
            initial focus goes to waiting for the agents where that's offered,
            else to Cancel, and restarting now turns destructive. */}
        <AlertDialogClose
          render={
            <Button
              data-alert-dialog-primary-action={
                hasRunningSessions && !canSchedule ? "true" : undefined
              }
              variant="outline"
            />
          }
        >
          Cancel
        </AlertDialogClose>
        {schedule ? (
          <>
            <Button onClick={onConfirm} variant="destructive-outline">
              Restart now
            </Button>
            <Button
              data-alert-dialog-primary-action={canSchedule ? "true" : undefined}
              disabled={!canSchedule}
              onClick={() => {
                schedule();
                onClose();
              }}
            >
              Restart when agents finish
            </Button>
          </>
        ) : (
          <Button onClick={onConfirm} variant={hasRunningSessions ? "destructive" : "default"}>
            {hasRunningSessions ? "Restart Anyway" : "Restart"}
          </Button>
        )}
      </AlertDialogFooter>
    </>
  );
}

/**
 * In-app confirmation for restart-to-install, mounted once at the root and
 * driven by `confirmDesktopUpdateInstall` (sidebar version card, Settings
 * About row). Replaces the bare OS confirm so the prompt can name the
 * incoming version and say whether agent sessions are still running. While
 * they are, it offers to restart when they finish, and once that was asked
 * for it says what the restart waits for and can call it off.
 */
export function DesktopUpdateInstallDialog() {
  const request = useDesktopUpdateInstallConfirmationRequest();
  useWatchRestartWhenAgentsFinish(useDesktopUpdateState().data ?? null);
  // Keep the last request rendered while the popup animates closed, so the
  // card doesn't collapse to an empty shell mid-fade.
  const [renderedRequest, setRenderedRequest] = useState(request);
  if (request !== null && request !== renderedRequest) {
    setRenderedRequest(request);
  }
  const shownRequest = request ?? renderedRequest;
  const version =
    shownRequest?.state.downloadedVersion ?? shownRequest?.state.availableVersion ?? null;
  // Held here, not in the body: the answer comes after the prompt has closed.
  const whenAgentsFinish = useRestartWhenAgentsFinish(version);

  return (
    <AlertDialog
      open={request !== null}
      onOpenChange={(open) => {
        if (!open) resolveDesktopUpdateInstallConfirmation(false);
      }}
    >
      <AlertDialogPopup className="max-w-md">
        {shownRequest ? (
          <DesktopUpdateInstallDialogBody
            version={version}
            whenAgentsFinish={whenAgentsFinish}
            onConfirm={() => resolveDesktopUpdateInstallConfirmation(true)}
            onClose={() => resolveDesktopUpdateInstallConfirmation(false)}
          />
        ) : null}
      </AlertDialogPopup>
    </AlertDialog>
  );
}
