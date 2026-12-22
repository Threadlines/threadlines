import { useIsMutating, useQuery } from "@tanstack/react-query";
import {
  hasPendingIdleUpdate,
  type EnvironmentId,
  type FleetDesktopStatus,
  type ServerConfig,
} from "@threadlines/contracts";
import { placeById } from "@threadlines/shared/appPlaces";
import { randomUUIDv4Sync } from "@threadlines/shared/uuid";
import { TriangleAlert } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { useMoveThreadsOffered } from "../../environments/links/threadMoves";
import { isUncertainDispatchFailure } from "../../rpc/transportError";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { openMoveThreadsDialog } from "../MoveThreadsDialog";
import {
  formatProviderUpdateList,
  type ProviderUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { SettingsRow } from "../settings/settingsLayout";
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
import { Checkbox } from "../ui/checkbox";
import { IdleUpdateButton } from "./FleetIdleUpdate";
import { FleetSoftwareRow } from "./FleetSoftwareRow";
import { fleetAgents } from "./fleetSoftware.logic";
import {
  FLEET_RECONNECT_WAIT_MS,
  pendingRestart,
  rememberRestart,
  restartResolved,
  restartMessage,
} from "./fleetRestart";
import { desktopQuery, useDesktopCommand } from "./fleetDesktopUpdates";

/** How the app stands in a few words, or the sentence that says what went wrong. */
function describe(desktop: FleetDesktopStatus): { status?: string; problem?: string } {
  if (desktop.checking) return { status: "Checking the downloaded version..." };
  if (desktop.error === "download" && desktop.stage === "available")
    return { problem: `Couldn't download ${desktop.version}. Try again.` };
  if (desktop.error === "install" && desktop.stage === "available")
    return { problem: `The installer for ${desktop.version} is missing. Download it again.` };
  if (desktop.error === "install" && desktop.stage === "downloaded")
    return {
      problem: `Couldn't install ${desktop.version}. The download is still available.`,
    };
  switch (desktop.stage) {
    case "checking":
      return { status: "Checking for updates..." };
    case "current":
      return { status: "Up to date" };
    case "available":
      return { status: `${desktop.version} available` };
    case "downloading":
      return {
        status: `Downloading ${desktop.version}${desktop.percent === null ? "..." : ` (${Math.floor(desktop.percent)}%)`}`,
      };
    case "downloaded":
      return { status: `${desktop.version} ready` };
    case "restarting":
      return { status: "Restarting Threadlines..." };
    case "error":
      return { problem: "The last update failed. Check again." };
    case "idle":
      return {};
  }
}

export function FleetDesktopRow({
  environmentId: id,
  config,
  label,
  fallback,
}: {
  environmentId: EnvironmentId;
  config: ServerConfig | null;
  label: string;
  fallback: ReactNode;
}) {
  const supported = config?.fleetUpdateProtocol === 1;
  const query = useQuery({ ...desktopQuery(id, supported), subscribed: supported });
  const status = supported && !query.isError ? query.data : null;
  const desktop = status?.desktop;
  const action = useDesktopCommand(id, label);
  const busy = useIsMutating({ mutationKey: ["fleet-desktop-command", id] }) > 0;
  const canMove = useMoveThreadsOffered(desktop?.stage === "downloaded" ? id : null, null);
  const [offer, setOffer] = useState<{
    action: "download" | "restart";
    force?: boolean;
    version: string;
    offerId: string;
    agents: ProviderUpdateCandidate[];
  } | null>(null);
  const [keepThreads, setKeepThreads] = useState<string[]>([]);
  const [selected, setSelected] = useState<ProviderUpdateCandidate[]>([]);
  const [pending, setPending] = useState(() => pendingRestart(id));
  const now = useRelativeTimeTick(5000);
  const receipt = restartMessage(status, pending, now, label);
  if (
    offer &&
    (!status?.allowed ||
      desktop?.offerId !== offer.offerId ||
      desktop.stage !== (offer.action === "download" ? "available" : "downloaded"))
  ) {
    setOffer(null);
  }
  const resolved = restartResolved(status, pending, now);
  if (resolved) setPending(null);
  useEffect(() => {
    if (restartResolved(status, pendingRestart(id), now)) rememberRestart(id, null);
  }, [id, status, now]);

  if (!status || !desktop || !config) {
    if (pending) return <SettingsRow place="fleet.threadlines" description={receipt} />;
    if (supported && query.isError)
      return (
        <FleetSoftwareRow
          place="fleet.threadlines"
          name={placeById("fleet.threadlines").title}
          version={config.environment.serverVersion}
          note="Couldn't reach the desktop updater."
          control={
            <Button size="xs" variant="outline" onClick={() => void query.refetch()}>
              Try again
            </Button>
          }
        />
      );
    return fallback;
  }

  const failedMoves = status.failedMoves ?? [];
  const needsDecision = failedMoves.some((move) => !keepThreads.includes(move.key));
  const blocked = status.blockers.length > 0 || needsDecision;
  const hardBlockers = status.hardBlockers;
  const supportsForce = hardBlockers !== undefined;
  const hardBlocked = supportsForce && hardBlockers.length > 0;
  const canForce = supportsForce && !hardBlocked && status.forceAllowed === true;
  const needsForcePermission = supportsForce && !hardBlocked && status.forceAllowed === false;
  const continueAfterRestart = status.continueAfterRestart ?? config.settings.continueAfterRestart;
  const ready = desktop.stage === "downloaded";
  const waiting = !!pending && now - pending.startedAt < FLEET_RECONNECT_WAIT_MS;
  const running =
    busy ||
    hasPendingIdleUpdate(status.idleUpdate) ||
    waiting ||
    !!desktop.checking ||
    ["downloading", "checking", "restarting"].includes(desktop.stage);
  const review = (force = false) => {
    if (!desktop.version || !desktop.offerId || (!ready && desktop.stage !== "available")) {
      action.mutate({ command: { action: "check" } });
      return;
    }
    setSelected([]);
    setOffer({
      action: ready ? "restart" : "download",
      ...(ready && force ? { force: true } : {}),
      version: desktop.version,
      offerId: desktop.offerId,
      agents: ready
        ? []
        : fleetAgents(config.providers).flatMap((group) =>
            group.canUpdate && group.candidate ? [group.candidate] : [],
          ),
    });
  };
  const forcing = offer?.action === "restart" && offer.force === true && status.blockers.length > 0;
  const restartBlocked = forcing ? needsDecision || hardBlocked || !canForce : blocked;
  const confirm = () => {
    if (!offer || offer.offerId !== desktop.offerId || running || !status.allowed) return;
    const { version, offerId } = offer;
    if (offer.action === "restart") {
      if (restartBlocked || !ready) return;
      const requestId = randomUUIDv4Sync();
      const record = { requestId, version, startedAt: Date.now() };
      rememberRestart(id, record);
      setPending(record);
      action.mutate(
        {
          command: { action: "restart", version, offerId, requestId },
          keepThreads,
          ...(forcing
            ? {
                force: true,
                ...(continueAfterRestart ? { expectContinueAfterRestart: true } : {}),
              }
            : {}),
        },
        {
          onError(error) {
            if (!isUncertainDispatchFailure(error)) setPending(null);
          },
        },
      );
    } else {
      action.mutate({ command: { action: "download", version, offerId }, agents: selected });
    }
    setOffer(null);
  };
  const blockers = needsDecision
    ? `These threads didn't move and are still on ${label}. ${failedMoves.map((move) => move.title).join(", ")}.`
    : status.blockers.length
      ? hardBlocked
        ? `Waiting for ${status.blockers.join(", ")}. Finish that work on ${label} before restarting.`
        : canForce
          ? `Busy with ${status.blockers.join(", ")}.${continueAfterRestart ? " Continue after a restart is on." : " Continue after a restart is off."}`
          : needsForcePermission
            ? `Waiting for ${status.blockers.join(", ")}. Update ${label} or allow restarting with active work on ${label} in Fleet, or wait until idle.`
            : `Waiting for ${status.blockers.join(", ")}. Finish work or close busy terminals on ${label} first.`
      : "";
  const standing = describe(desktop);
  const idleUpdate =
    config.fleetIdleUpdates &&
    !failedMoves.length &&
    desktop.version &&
    desktop.offerId &&
    (ready || desktop.stage === "available")
      ? {
          id,
          label,
          nightly: desktop.channel === "nightly",
          target: {
            kind: "app" as const,
            offerId: desktop.offerId,
            currentVersion: desktop.currentVersion,
            version: desktop.version,
          },
        }
      : null;
  return (
    <FleetSoftwareRow
      place="fleet.threadlines"
      data-testid="fleet-desktop"
      name={placeById("fleet.threadlines").title}
      version={desktop.currentVersion}
      status={standing.status ?? null}
      details={[
        // A newer version on the line already shows which channel it is from.
        standing.status && desktop.stage !== "current"
          ? null
          : desktop.channel === "nightly"
            ? "Nightly"
            : "Stable",
      ]}
      note={[
        standing.problem,
        !status.allowed
          ? `Ask the owner of ${label} to allow app updates for this device in Fleet.`
          : hasPendingIdleUpdate(status.idleUpdate)
            ? null
            : blockers,
        receipt,
      ]
        .filter(Boolean)
        .join(" ")}
      control={
        !status.allowed || running ? null : (
          <div className="flex flex-wrap items-center gap-2 sm:justify-end">
            {/* Busy: waiting is one of the ways forward. Otherwise the review offers it. */}
            {idleUpdate && ready && blocked ? <IdleUpdateButton {...idleUpdate} size="xs" /> : null}
            {ready && blocked ? (
              needsDecision ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setKeepThreads(failedMoves.map((move) => move.key))}
                >
                  Keep threads here
                </Button>
              ) : (
                <>
                  {canMove ? (
                    <Button
                      size="xs"
                      variant="outline"
                      onClick={() =>
                        openMoveThreadsDialog({
                          sourceEnvironmentId: id,
                          targetEnvironmentId: null,
                        })
                      }
                    >
                      Move threads first
                    </Button>
                  ) : null}
                  {canForce ? (
                    <Button size="xs" variant="destructive-outline" onClick={() => review(true)}>
                      Restart anyway
                    </Button>
                  ) : null}
                </>
              )
            ) : (
              <Button size="xs" variant="outline" onClick={() => review()}>
                {ready
                  ? "Restart to update"
                  : desktop.stage === "available"
                    ? "Download"
                    : "Check for updates"}
              </Button>
            )}
          </div>
        )
      }
    >
      {offer ? (
        <AlertDialog
          open
          onOpenChange={(open) => {
            if (!open) setOffer(null);
          }}
        >
          <AlertDialogPopup>
            <AlertDialogHeader>
              <AlertDialogTitle className={forcing ? "flex items-center gap-2" : undefined}>
                {forcing ? (
                  <TriangleAlert aria-hidden className="size-4 shrink-0 text-destructive" />
                ) : null}
                {offer.action === "restart"
                  ? forcing
                    ? `Restart Threadlines on ${label} anyway?`
                    : `Restart Threadlines on ${label}?`
                  : `Download Threadlines ${offer.version} on ${label}?`}
              </AlertDialogTitle>
              <AlertDialogDescription>
                {offer.action === "restart"
                  ? restartBlocked
                    ? offer.force && hardBlocked
                      ? `Waiting for ${hardBlockers.join(", ")}. ${label} cannot restart until that finishes.`
                      : offer.force && needsForcePermission
                        ? `Update ${label} or allow restarting with active work on ${label} in Fleet.`
                        : blockers
                    : forcing
                      ? continueAfterRestart
                        ? `${label} will install ${offer.version} and briefly disconnect while busy with ${status.blockers.join(", ")}.${failedMoves.length ? " The threads that did not move will stay here." : ""} Continue after a restart is on, so turns you started will pick back up after reconnect. Terminals, background tasks, side turns, unsent question drafts, turns waiting on approval or a question, and running scheduled tasks will stop.`
                        : `${label} will install ${offer.version} and briefly disconnect while busy with ${status.blockers.join(", ")}.${failedMoves.length ? " The threads that did not move will stay here." : ""} Continue after a restart is off on ${label}, so active threads, terminals, background tasks, side turns, and unsent question drafts will stop.`
                      : `${label} will install ${offer.version} and briefly disconnect.${failedMoves.length ? " The threads that did not move will stay here." : ""} Restarting closes its terminals. Threadlines will check for active work again first.`
                  : `${label} will keep running. You decide when to restart Threadlines.`}
              </AlertDialogDescription>
            </AlertDialogHeader>
            {offer.agents.length ? (
              <div className="space-y-2 text-sm">
                <p>Also install these agent updates after the download</p>
                {offer.agents.map((agent) => (
                  <label key={agent.instanceId} className="flex items-center gap-2">
                    <Checkbox
                      checked={selected.includes(agent)}
                      onCheckedChange={(checked) =>
                        setSelected((list) =>
                          checked ? [...list, agent] : list.filter((item) => item !== agent),
                        )
                      }
                    />
                    {formatProviderUpdateList([agent])}
                    {agent.community ? " (unreviewed community update)" : ""}
                  </label>
                ))}
              </div>
            ) : null}
            <AlertDialogFooter>
              <AlertDialogClose
                render={
                  <Button
                    data-alert-dialog-primary-action={forcing ? "true" : undefined}
                    variant="outline"
                  />
                }
              >
                Cancel
              </AlertDialogClose>
              {idleUpdate && !forcing ? (
                <IdleUpdateButton {...idleUpdate} onSchedule={() => setOffer(null)} />
              ) : null}
              <Button
                variant={forcing ? "destructive" : "default"}
                disabled={running || (offer.action === "restart" && restartBlocked)}
                onClick={confirm}
              >
                {offer.action === "restart"
                  ? forcing
                    ? "Restart anyway"
                    : "Restart now"
                  : selected.length
                    ? "Download and update agents"
                    : "Download now"}
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </FleetSoftwareRow>
  );
}
