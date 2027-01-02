import type { EnvironmentId, FleetLinkStepOutcome } from "@threadlines/contracts";
import { CircleCheckIcon, MonitorUpIcon, TriangleAlertIcon } from "lucide-react";
import { useMemo, useState } from "react";

import {
  type ComputerLinkTarget,
  linkComputerDirections,
  useComputerLinksStore,
} from "~/environments/links/computerLinks";
import { useMoveThreadsOffered } from "~/environments/links/threadMoves";
import { usePrimaryEnvironmentDescriptor } from "~/environments/primary";
import {
  useSavedEnvironmentRegistryStore,
  useSavedEnvironmentRuntimeStore,
} from "~/environments/runtime";
import { getWsConnectionUiState, useWsConnectionStatus } from "~/rpc/wsConnectionState";
import { selectSidebarThreadsAcrossEnvironments, useStore } from "~/store";
import { recordFleetStep } from "../../fleet/fleetStepTelemetry";
import { NewThreadOnComputer } from "../../fleet/FleetWorkActions";
import { openMoveThreadsDialog } from "../../MoveThreadsDialog";
import { Button } from "../../ui/button";
import { DialogFooter, DialogPanel } from "../../ui/dialog";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../../ui/select";
import { Spinner } from "../../ui/spinner";

interface LinkPartner extends ComputerLinkTarget {}

/** What the step after a computer connects can offer about linking it. */
type NewComputerLinkOffer =
  /** One of the connections isn't up yet: there may be a question to come. */
  | { readonly status: "connecting"; readonly newComputerConnected: boolean }
  /** `outdated`, one of the two, runs a Threadlines from before links. */
  | {
      readonly status: "too-old";
      readonly partner: LinkPartner;
      readonly outdated: ComputerLinkTarget;
    }
  /** Linked both ways already, or nothing to link it with. */
  | { readonly status: "nothing" }
  | {
      readonly status: "ask";
      readonly partners: ReadonlyArray<LinkPartner>;
      /** No server of its own (hosted app, phone): the user picks which computer to link with. */
      readonly choosePartner: boolean;
      /** Each computer has said which links it has, so a pair linked before isn't asked about. */
      readonly linksKnown: boolean;
    };

/**
 * Who a newly connected computer could be linked with:
 * this app's own computer on the desktop or in a browser it serves;
 * on the hosted app or a phone, the other saved computers. Both must be
 * connected and take links.
 */
export function useNewComputerLinkOffer(newComputer: ComputerLinkTarget): NewComputerLinkOffer {
  const primary = usePrimaryEnvironmentDescriptor();
  const primaryConnected = getWsConnectionUiState(useWsConnectionStatus()) === "connected";
  const savedRecords = useSavedEnvironmentRegistryStore((state) => state.byId);
  const savedRuntime = useSavedEnvironmentRuntimeStore((state) => state.byId);
  const links = useComputerLinksStore((state) => state.byEnvironmentId);
  const { environmentId, label } = newComputer;
  return useMemo((): NewComputerLinkOffer => {
    const runtime = savedRuntime[environmentId];
    if (runtime?.connectionState !== "connected" || runtime.descriptor === null) {
      return { status: "connecting", newComputerConnected: false };
    }
    const candidates: LinkPartner[] = [];
    /** Connected, but from before links. */
    const outdated: LinkPartner[] = [];
    let waiting = false;
    if (primary !== null) {
      (primary.capabilities.computerLinks === true ? candidates : outdated).push({
        environmentId: primary.environmentId,
        label: primary.label,
      });
      waiting = !primaryConnected;
    } else {
      for (const record of Object.values(savedRecords)) {
        if (record.environmentId === environmentId) continue;
        const other = savedRuntime[record.environmentId];
        if (other?.connectionState === "connecting") waiting = true;
        if (other?.connectionState !== "connected" || other.descriptor === null) continue;
        (other.descriptor.capabilities.computerLinks === true ? candidates : outdated).push({
          environmentId: record.environmentId,
          label: record.label.trim() || other.descriptor.label,
        });
      }
    }
    const partner = candidates[0] ?? outdated[0];
    if (partner !== undefined && runtime.descriptor.capabilities.computerLinks !== true) {
      return { status: "too-old", partner, outdated: { environmentId, label } };
    }
    if (waiting && (primary !== null || candidates.length === 0)) {
      return { status: "connecting", newComputerConnected: true };
    }
    if (partner === undefined) return { status: "nothing" };
    if (candidates.length === 0) return { status: "too-old", partner, outdated: partner };
    // A pair already linked both ways has nothing to ask.
    const partners = candidates.filter(
      (partner) => missingDirections(partner, { environmentId, label }, links).length > 0,
    );
    return partners.length === 0
      ? { status: "nothing" }
      : {
          status: "ask",
          partners,
          choosePartner: primary === null,
          linksKnown:
            links[environmentId] !== undefined &&
            partners.every((entry) => links[entry.environmentId] !== undefined),
        };
  }, [environmentId, label, links, primary, primaryConnected, savedRecords, savedRuntime]);
}

function missingDirections(
  partner: ComputerLinkTarget,
  newComputer: ComputerLinkTarget,
  links: ReturnType<typeof useComputerLinksStore.getState>["byEnvironmentId"],
): Array<{ readonly asker: ComputerLinkTarget; readonly worker: ComputerLinkTarget }> {
  const has = (asker: ComputerLinkTarget, worker: ComputerLinkTarget) =>
    links[asker.environmentId]?.snapshot.outbound.some(
      (link) => link.remoteEnvironmentId === worker.environmentId && link.state === "active",
    ) === true;
  return [
    { asker: partner, worker: newComputer },
    { asker: newComputer, worker: partner },
  ].filter((direction) => !has(direction.asker, direction.worker));
}

/**
 * The Connect dialog's last step: whether to link the two computers, which
 * moving threads between them and agents working across both need. Link makes
 * both directions at the receiving computer's default, Ask first, and each
 * direction says if it failed (Retry tries only those). Linked, it offers
 * what the link is for. Not now closes.
 */
export function NewComputerLinkStep({
  newComputer,
  partners,
  choosePartner,
  connectedNote,
  onOutcome,
  onClose,
}: {
  readonly newComputer: ComputerLinkTarget;
  readonly partners: ReadonlyArray<LinkPartner>;
  /** Show which computer it links with ("Link with: Mac"), and let the user pick. */
  readonly choosePartner: boolean;
  /** The line saying the computer is connected, above the question. */
  readonly connectedNote: string;
  readonly onOutcome: (outcome: FleetLinkStepOutcome) => void;
  readonly onClose: () => void;
}) {
  // Kept whole, not looked up by id: linking takes it out of `partners`.
  const [partner, setPartner] = useState<LinkPartner>(partners[0]!);
  const links = useComputerLinksStore((state) => state.byEnvironmentId);
  const [step, setStep] = useState<"ask" | "linking" | "linked">("ask");
  const [failures, setFailures] = useState<ReadonlyArray<{
    readonly asker: ComputerLinkTarget;
    readonly worker: ComputerLinkTarget;
    readonly error: string;
  }> | null>(null);
  /** One direction was linked before, with a permission this step didn't set. */
  const [hadOneWay, setHadOneWay] = useState(false);
  const busy = step === "linking";

  const link = async () => {
    setStep("linking");
    // Until the answers are in; stays if the dialog closes before them.
    onOutcome("closed_while_linking");
    const directions =
      failures?.map(({ asker, worker }) => ({ asker, worker })) ??
      missingDirections(partner, newComputer, links);
    if (failures === null) setHadOneWay(directions.length < 2);
    const results = await linkComputerDirections(directions);
    const failed = results.flatMap((result) =>
      result.error === null
        ? []
        : [{ asker: result.asker, worker: result.worker, error: result.error }],
    );
    onOutcome(failed.length === 0 ? "linked" : "failed");
    setFailures(failed.length === 0 ? null : failed);
    setStep(failed.length === 0 ? "linked" : "ask");
  };

  if (step === "linked") {
    return (
      <LinkedStep
        partner={partner}
        newComputer={newComputer}
        hadOneWay={hadOneWay}
        onClose={onClose}
      />
    );
  }
  return (
    <>
      <DialogPanel className="space-y-4">
        <div className="flex items-start gap-2.5">
          <CircleCheckIcon aria-hidden className="mt-0.5 size-4.5 shrink-0 text-success" />
          <p className="text-sm font-medium text-foreground">{connectedNote}</p>
        </div>
        <div className="space-y-2 border-t border-group-divider pt-3.5">
          <p className="text-sm font-medium wrap-anywhere text-foreground">
            Link {partner.label} and {newComputer.label}?
          </p>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Linking lets you move threads between them and lets agents on one start work on the
            other. With Ask first, you allow each thread before it moves or starts, and each chat
            before an agent reads it. You can change this in Fleet.
          </p>
          {choosePartner || partners.length > 1 ? (
            <div className="flex items-center gap-2 pt-1">
              <span className="text-xs text-muted-foreground">Link with</span>
              <Select
                value={partner.environmentId}
                disabled={busy}
                onValueChange={(value) => {
                  const picked = partners.find(
                    (entry) => entry.environmentId === (value as EnvironmentId),
                  );
                  if (!picked) return;
                  setPartner(picked);
                  setFailures(null);
                }}
              >
                <SelectTrigger size="sm" className="w-44" aria-label="Link with">
                  <SelectValue>{partner.label}</SelectValue>
                </SelectTrigger>
                <SelectPopup align="start" alignItemWithTrigger={false}>
                  {partners.map((entry) => (
                    <SelectItem key={entry.environmentId} value={entry.environmentId}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          ) : null}
          {failures !== null ? (
            <ul className="space-y-1 pt-1" data-testid="connect-link-failures">
              {failures.map((failure) => (
                <li
                  key={`${failure.asker.environmentId}>${failure.worker.environmentId}`}
                  className="flex items-start gap-1.5 text-xs text-warning"
                >
                  <TriangleAlertIcon aria-hidden className="mt-px size-3.5 shrink-0" />
                  <span>
                    {failure.asker.label}&apos;s agents on {failure.worker.label}: {failure.error}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      </DialogPanel>
      <DialogFooter className="items-center">
        <span className="flex-1" />
        <Button
          size="sm"
          variant="outline"
          disabled={busy}
          onClick={() => {
            if (failures === null) onOutcome("not_now");
            onClose();
          }}
        >
          Not now
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void link()}
          data-testid="connect-link-confirm"
        >
          {busy ? <Spinner className="size-3.5" /> : null}
          {failures !== null ? "Retry" : "Link (Ask first)"}
        </Button>
      </DialogFooter>
    </>
  );
}

/** The two are linked: says what that means, and offers to use it. */
function LinkedStep({
  partner,
  newComputer,
  hadOneWay,
  onClose,
}: {
  readonly partner: LinkPartner;
  readonly newComputer: ComputerLinkTarget;
  readonly hadOneWay: boolean;
  readonly onClose: () => void;
}) {
  const hasThreads = useStore((state) =>
    selectSidebarThreadsAcrossEnvironments(state).some(
      (thread) =>
        thread.environmentId === partner.environmentId &&
        thread.archivedAt === null &&
        thread.moveStatus === undefined,
    ),
  );
  const canMove =
    useMoveThreadsOffered(partner.environmentId, newComputer.environmentId) && hasThreads;
  return (
    <>
      <DialogPanel className="space-y-4" data-testid="connect-linked">
        <div className="flex items-start gap-2.5">
          <CircleCheckIcon aria-hidden className="mt-0.5 size-4.5 shrink-0 text-success" />
          <div className="min-w-0 space-y-1">
            <p className="text-sm font-medium wrap-anywhere text-foreground">
              {partner.label} and {newComputer.label} are linked.
            </p>
            <p className="text-xs leading-relaxed text-muted-foreground">
              {hadOneWay
                ? "Check or change what each computer allows in Fleet."
                : "Each computer asks first before a thread moves or starts on it, and before an agent reads its chats."}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap gap-2 ps-7 empty:hidden">
          {canMove ? (
            <Button
              size="sm"
              variant="outline"
              className="max-w-full"
              onClick={() => {
                recordFleetStep({ kind: "fleet_linked_clicked", action: "move_threads" });
                onClose();
                openMoveThreadsDialog({
                  sourceEnvironmentId: partner.environmentId,
                  targetEnvironmentId: newComputer.environmentId,
                });
              }}
            >
              <MonitorUpIcon aria-hidden className="size-3.5" />
              <span className="truncate">Move threads to {newComputer.label}</span>
            </Button>
          ) : null}
          <NewThreadOnComputer
            environmentId={newComputer.environmentId}
            label={newComputer.label}
            size="sm"
            newThreadLabel={`New thread on ${newComputer.label}`}
            addProjectLabel={`Add a project on ${newComputer.label}`}
            onPick={(action) => {
              recordFleetStep({ kind: "fleet_linked_clicked", action });
              onClose();
            }}
          />
        </div>
      </DialogPanel>
      <DialogFooter className="items-center">
        <span className="flex-1" />
        <Button size="sm" onClick={onClose}>
          Done
        </Button>
      </DialogFooter>
    </>
  );
}
