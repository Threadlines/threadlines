import { hasPendingIdleUpdate, type EnvironmentId } from "@threadlines/contracts";
import { placeById } from "@threadlines/shared/appPlaces";
import { useIsMutating, useMutation, useQueries, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState, useSyncExternalStore } from "react";
import { useShallow } from "zustand/react/shallow";

import { usePrimaryEnvironmentId } from "../../environments/primary";
import { isPrimaryEnvironmentOnThisComputer } from "../../environments/primary/target";
import { nextPlaceArrivalHash } from "../../placeArrival";
import { trackProviderUpdates } from "../../providerUpdateRunStore";
import { getServerConfig } from "../../rpc/serverState";
import { isEnvironmentApiAvailable, useEnvironmentApiAvailable } from "../../environmentApi";
import {
  subscribeEnvironmentConnections,
  useSavedEnvironmentRegistryStore,
} from "../../environments/runtime";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { isUncertainDispatchFailure } from "../../rpc/transportError";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import {
  formatProviderList,
  formatProviderUpdateList,
  isProviderUpdateActive,
  type ProviderUpdateCandidate,
} from "../ProviderUpdateLaunchNotification.logic";
import { ProviderUpdatePopover } from "../settings/ProviderUpdatePopover";
import { SettingsRow, SettingsSection } from "../settings/settingsLayout";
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
import { failureNotice, toastManager } from "../ui/toast";
import { FleetBatchProgress, FleetBatchReview } from "./FleetBatchReview";
import { useFleetBatch } from "./useFleetBatch";
import type { BatchResult } from "./fleetBatch.logic";
import { IdleUpdateButton, IdleUpdateRow, idleSummary } from "./FleetIdleUpdate";
import { FleetDesktopRow } from "./FleetDesktopRow";
import { FleetSoftwareRow } from "./FleetSoftwareRow";
import { desktopQuery } from "./fleetDesktopUpdates";
import { useFleetData } from "./FleetLayout";
import { fleetEntryRoute } from "./fleetLinks.logic";
import { fleetAgents, type FleetAgent } from "./fleetSoftware.logic";
import { updateFleetAgent, useReadyFleetConfigs } from "./fleetSoftware";

export function FleetUpdatesSummary() {
  const { directory, reach } = useFleetData();
  const configFor = useReadyFleetConfigs();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const primary = usePrimaryEnvironmentId();
  const batch = useFleetBatch(primary);
  const [review, setReview] = useState<"all" | BatchResult | null>(null);
  const computers = directory.flatMap((entry) =>
    entry.environmentId && (entry.kind === "saved" || entry.kind === "this")
      ? [{ id: entry.environmentId, label: entry.displayLabel }]
      : [],
  );
  const supportedIds = directory.flatMap((entry) =>
    entry.environmentId &&
    (entry.kind === "saved" || entry.kind === "this") &&
    (configFor(entry.environmentId)?.fleetUpdateProtocol === 1 ||
      configFor(entry.environmentId)?.fleetIdleUpdates)
      ? [entry.environmentId]
      : [],
  );
  // A saved computer can send its config before its connection registers.
  // Start the first status request as soon as that connection can answer.
  const available = useShallow((ids: EnvironmentId[]) => ids.filter(isEnvironmentApiAvailable));
  const desktopIds = useSyncExternalStore(subscribeEnvironmentConnections, () =>
    available(supportedIds),
  );
  const desktops = useQueries({ queries: desktopIds.map((id) => desktopQuery(id)) });
  const unavailable: string[] = [];
  const updates = directory.flatMap((entry) => {
    if (!entry.environmentId || (entry.kind !== "saved" && entry.kind !== "this")) return [];
    const config = configFor(entry.environmentId);
    if (!config) {
      const computer = reach.get(entry.environmentId);
      // The user disconnected it, so nothing here is waiting for it.
      if (computer?.disconnected) return [];
      const reason = computer?.needsNewCode
        ? "sign-in ended"
        : computer?.reachable
          ? "syncing"
          : "offline";
      unavailable.push(`${entry.displayLabel} (${reason})`);
      return [];
    }
    const agents = fleetAgents(config.providers);
    const candidates = agents.flatMap(({ candidate, provider, canUpdate }) =>
      candidate && !isProviderUpdateActive(provider)
        ? [`${formatProviderUpdateList([candidate])}${canUpdate ? "" : " (manual)"}`]
        : [],
    );
    const active = agents.flatMap(({ provider }) =>
      isProviderUpdateActive(provider) ? [provider] : [],
    );
    const query = desktops[desktopIds.indexOf(entry.environmentId)];
    const scheduled = query?.isError ? null : query?.data?.idleUpdate;
    if (scheduled && hasPendingIdleUpdate(scheduled))
      return [{ entry, description: idleSummary(scheduled) }];
    const app = query?.isError ? null : query?.data?.desktop;
    if (
      app?.version &&
      ["available", "downloading", "downloaded", "restarting"].includes(app.stage)
    ) {
      candidates.unshift(
        `Threadlines ${app.version}${app.stage === "downloaded" ? " (restart required)" : ""}`,
      );
    }
    if (!candidates.length && !active.length) return [];
    const description = [
      active.length ? `Updating ${formatProviderList(active)}...` : null,
      candidates.join(", "),
    ]
      .filter(Boolean)
      .join(" ");
    return [{ entry, description }];
  });
  const hasBatchSupport = updates.some(
    ({ entry }) => entry.environmentId && configFor(entry.environmentId)?.fleetBatchUpdates,
  );
  return (
    <>
      {primary && review ? (
        <FleetBatchReview
          key={primary}
          computers={computers}
          primary={primary}
          retry={review === "all" ? undefined : review}
          start={batch.start}
          onClose={() => setReview(null)}
        />
      ) : null}
      {batch.progress.rows.length ? (
        <FleetBatchProgress
          batch={batch}
          onRetry={setReview}
          statusFor={(id) => {
            const result = desktops[desktopIds.indexOf(id)];
            return result?.isError ? null : result?.data;
          }}
        />
      ) : updates.length > 0 ? (
        <SettingsSection
          className="mt-5"
          title={
            desktopIds.length
              ? `Updates on ${updates.length} ${updates.length === 1 ? "computer" : "computers"}`
              : updates.length === 1
                ? "Agent updates on 1 computer"
                : `Agent updates on ${updates.length} computers`
          }
          headerAction={
            primary && hasBatchSupport ? (
              <Button size="xs" variant="outline" onClick={() => setReview("all")}>
                Review batch
              </Button>
            ) : null
          }
          collapsible={{ open, onOpenChange: setOpen }}
          data-testid="fleet-updates"
        >
          {updates.map(({ entry, description }) => (
            <SettingsRow
              key={entry.key}
              title={entry.displayLabel}
              description={description}
              control={
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() =>
                    void navigate({
                      ...fleetEntryRoute(entry),
                      hash: nextPlaceArrivalHash("fleet.software"),
                    })
                  }
                >
                  Review updates
                </Button>
              }
            />
          ))}
          {unavailable.length > 0 ? (
            <SettingsRow title="Waiting for versions" description={unavailable.join(", ")} />
          ) : null}
        </SettingsSection>
      ) : null}
    </>
  );
}

interface ComputerProps {
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

export function FleetSoftwareGroup({ environmentId, label }: ComputerProps) {
  const configFor = useReadyFleetConfigs();
  const config = configFor(environmentId);
  const navigate = useNavigate();
  const localDesktop =
    usePrimaryEnvironmentId() === environmentId && isPrimaryEnvironmentOnThisComputer();
  const connected = useEnvironmentApiAvailable(environmentId);
  const ssh = useSavedEnvironmentRegistryStore((state) => !!state.byId[environmentId]?.desktopSsh);
  const disconnected = useSavedEnvironmentRegistryStore(
    (state) => state.byId[environmentId]?.disconnectedByUser === true,
  );
  const now = useRelativeTimeTick(30_000);
  const idleEnabled = !!config?.fleetIdleUpdates && connected;
  const query = useQuery({ ...desktopQuery(environmentId, idleEnabled), subscribed: idleEnabled });
  const scheduled = idleEnabled && !query.isError ? query.data?.idleUpdate : undefined;
  const pending = hasPendingIdleUpdate(scheduled);
  return (
    <SettingsSection place="fleet.software" data-testid="fleet-software">
      {scheduled ? (
        <IdleUpdateRow
          key={scheduled.requestId}
          update={scheduled}
          id={environmentId}
          label={label}
        />
      ) : null}
      <FleetDesktopRow
        environmentId={environmentId}
        label={label}
        config={connected ? config : null}
        fallback={
          config && connected ? (
            <FleetSoftwareRow
              place="fleet.threadlines"
              name={placeById("fleet.threadlines").title}
              version={config.environment.serverVersion}
              note={
                localDesktop
                  ? "Check for app updates in General settings."
                  : ssh
                    ? "The desktop app chooses the server version when it launches over SSH."
                    : `Update the app or server directly on ${label}.`
              }
              control={
                localDesktop ? (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      void navigate({
                        to: "/settings/general",
                        hash: nextPlaceArrivalHash("general.version"),
                      })
                    }
                  >
                    Open General settings
                  </Button>
                ) : null
              }
            />
          ) : (
            <SettingsRow
              title="Software unavailable"
              description={
                disconnected
                  ? `Connect to ${label} to see its installed versions.`
                  : `Waiting for ${label} to report its installed versions.`
              }
            />
          )
        }
      />
      {config && connected ? (
        <>
          {fleetAgents(config.providers).map((agent) => (
            <AgentRow
              key={agent.key}
              agent={agent}
              canSchedule={idleEnabled && !pending && !!query.data && !query.isError}
              scheduled={pending}
              environmentId={environmentId}
              label={label}
              now={now}
            />
          ))}
        </>
      ) : null}
    </SettingsSection>
  );
}

function AgentRow({
  agent,
  canSchedule,
  scheduled,
  environmentId,
  label,
  now,
}: ComputerProps & {
  readonly agent: FleetAgent;
  canSchedule: boolean;
  scheduled: boolean;
  readonly now: number;
}) {
  const { provider, candidate } = agent;
  const [offer, setOffer] = useState<ProviderUpdateCandidate | null>(null);
  const name = formatProviderList([candidate ?? provider]);
  const mutationKey = ["fleet-agent-update", environmentId, agent.key];
  const pending = useIsMutating({ mutationKey }) > 0;
  const followsThisComputer = () => getServerConfig()?.environment.environmentId === environmentId;
  const mutation = useMutation({
    mutationKey,
    retry: false,
    networkMode: "always",
    // ProviderUpdateProgress already follows this window's current backend.
    // Other computers need their own notice, even after leaving Fleet.
    onMutate: () => (followsThisComputer() ? trackProviderUpdates([agent.key]) : null),
    mutationFn: (offered: ProviderUpdateCandidate) => updateFleetAgent(environmentId, offered),
    onSuccess: (result, offered) => {
      if (followsThisComputer()) return;
      const state = result?.updateState;
      if (state?.status === "succeeded") {
        toastManager.add({
          type: "success",
          title:
            result?.version && result.version !== offered.version
              ? `Updated ${name} on ${label}`
              : `${name} update finished on ${label}`,
          description: result?.version ?? undefined,
        });
      } else if (state?.status === "failed") {
        toastManager.add(
          failureNotice({
            title: `Couldn't update ${name} on ${label}`,
            reason: state.message ?? "The update failed.",
          }),
        );
      } else {
        toastManager.add({
          type: "warning",
          title: `Check ${name} on ${label}`,
          description: state?.message ?? "The computer hasn't confirmed the update.",
        });
      }
    },
    onError: (error, _offered, tracking) => {
      tracking?.reportStartFailure(agent.key, error);
      if (tracking && followsThisComputer()) return;
      toastManager.add(
        isUncertainDispatchFailure(error)
          ? {
              type: "warning",
              title: `Couldn't confirm the ${name} update on ${label}`,
              description: "Check its version after reconnecting before trying again.",
            }
          : failureNotice({ title: `Couldn't update ${name} on ${label}`, error }),
      );
    },
  });
  const state = provider.updateState;
  const busy = pending || isProviderUpdateActive(provider);
  const current = candidate ?? provider;
  const checked = current.versionAdvisory?.checkedAt;
  const failed = !busy && (state?.status === "failed" || state?.status === "unchanged");
  const status = busy
    ? state?.status === "queued"
      ? "Waiting to update..."
      : "Updating..."
    : failed
      ? state?.status === "failed"
        ? "Update failed"
        : "Not updated"
      : candidate
        ? `${candidate.versionAdvisory.latestVersion} available`
        : current.versionAdvisory?.status === "current"
          ? "Up to date"
          : "Update status unknown";
  return (
    <FleetSoftwareRow
      data-testid={`fleet-agent-${agent.key}`}
      name={name}
      version={current.version}
      status={status}
      details={[
        // Being signed in is the usual case, so only its absence is worth a word.
        current.auth.status === "unauthenticated" ? "Signed out" : null,
        // Once there is an update to act on, when it was found no longer matters.
        checked && !busy && !failed && !candidate
          ? `Checked ${formatRelativeTimeLabel(checked, now)}`
          : null,
      ]}
      note={failed ? state?.message : null}
      control={
        busy || !candidate || scheduled ? null : agent.canUpdate ? (
          <Button size="xs" variant="outline" onClick={() => setOffer(candidate)}>
            Update
          </Button>
        ) : (
          <ProviderUpdatePopover
            liveProvider={candidate}
            displayName={name}
            manualOn={label}
            trigger={
              <Button size="xs" variant="outline">
                How to update
              </Button>
            }
          />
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
              <AlertDialogTitle>
                Update {formatProviderList([offer])} on {label}?
              </AlertDialogTitle>
              <AlertDialogDescription>
                {label} will install {formatProviderUpdateList([offer])}.
                {offer.community ? " Threadlines hasn't reviewed this version." : null}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
              {canSchedule &&
              candidate?.version &&
              !candidate.community &&
              candidate.versionAdvisory.canUpdateWhenIdle ? (
                <IdleUpdateButton
                  id={environmentId}
                  label={label}
                  target={{
                    kind: "agent",
                    provider: candidate.driver,
                    instanceId: candidate.instanceId,
                    currentVersion: candidate.version,
                    version: candidate.versionAdvisory.latestVersion,
                  }}
                  onSchedule={() => setOffer(null)}
                />
              ) : null}
              <Button
                disabled={busy}
                onClick={() => {
                  setOffer(null);
                  mutation.mutate(offer);
                }}
              >
                Update now
              </Button>
            </AlertDialogFooter>
          </AlertDialogPopup>
        </AlertDialog>
      ) : null}
    </FleetSoftwareRow>
  );
}
