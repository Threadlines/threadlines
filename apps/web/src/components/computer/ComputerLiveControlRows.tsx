/**
 * The live control rows docked to the top of the composer
 * (docs/design/native-computer-use-and-chrome.md, "In-thread live control
 * bar"): which app or Chrome tab this thread's agents control now, with Pause
 * or Resume and Stop on each, and a line for control or requests in other
 * threads on the same computer, so Stop all is always one click away.
 */
import type { ComputerActiveGrantSummary, EnvironmentId } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useState } from "react";

import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import { failureNotice } from "../ui/toastHelpers";
import { originHost } from "./ComputerApprovalCard";
import {
  pauseComputerGrant,
  stopAllComputerGrants,
  stopComputerGrant,
  type ThreadComputerControl,
} from "./computerState";

/** Whether the rows would draw anything, which squares the composer's top. */
export function hasComputerLiveControlRows(control: ThreadComputerControl | null): boolean {
  if (control === null) return false;
  return (
    control.grants.length > 0 ||
    control.otherGrants.length > 0 ||
    (control.trusted && control.otherApprovals.length > 0)
  );
}

/**
 * What a grant controls, in a few words: the app, or the tab's site and its
 * browser ("in Chrome" for Google Chrome, "in Brave" for Brave).
 */
export function grantTargetText(grant: ComputerActiveGrantSummary): string {
  if (grant.kind === "chrome_tab") {
    const site = grant.approvedOrigin ? originHost(grant.approvedOrigin) : grant.targetLabel;
    const browser = grant.chromeBrowserLabel?.trim();
    return `${site} in ${!browser || browser === "Google Chrome" ? "Chrome" : browser}`;
  }
  return grant.targetLabel;
}

function grantLead(grant: ComputerActiveGrantSummary) {
  const target = grantTargetText(grant);
  if (!grant.inspection) return `${grant.agentLabel} controls ${target}`;
  if (grant.status === "paused") return `${grant.agentLabel} · ${target}`;
  switch (grant.inspection) {
    case "snapshot":
      return `${grant.agentLabel} can read and capture ${target}`;
    case "screenshot":
      return `${grant.agentLabel} can capture ${target}`;
    case "interact":
      return `${grant.agentLabel} can control ${target} in the background`;
    case "foreground":
      return `${grant.agentLabel} can use the mouse and keyboard in ${target}`;
  }
}

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** Runs a control call, and says so in a notice when it fails. */
function useControlCall() {
  const [busy, setBusy] = useState(false);
  const run = (title: `Couldn't ${string}`, call: () => Promise<unknown>) => {
    setBusy(true);
    call()
      .catch((error: unknown) => {
        toastManager.add(failureNotice({ title, error }));
      })
      .finally(() => setBusy(false));
  };
  return { busy, run };
}

export function ComputerLiveControlRows({
  environmentId,
  control,
}: {
  readonly environmentId: EnvironmentId;
  readonly control: ThreadComputerControl | null;
}) {
  const navigate = useNavigate();
  const { busy, run } = useControlCall();
  if (control === null || !hasComputerLiveControlRows(control)) return null;
  const { grants, otherGrants, otherApprovals, trusted } = control;
  const totalGrants = grants.length + otherGrants.length;
  const waitingElsewhere = trusted ? otherApprovals : [];
  const hasElsewhereRow = otherGrants.length > 0;
  const hasWaitingRow = waitingElsewhere.length > 0;
  const stopAll = (
    <Button
      size="xs"
      variant="destructive-outline"
      disabled={busy}
      onClick={() => run("Couldn't stop agent control", () => stopAllComputerGrants(environmentId))}
    >
      Stop all
    </Button>
  );

  return (
    <div data-testid="computer-live-control">
      {grants.map((grant, index) => {
        const paused = grant.status === "paused";
        const localResumeOnly =
          paused && grant.inspection === "foreground" && control.state.localDesktopClient !== true;
        const last = index === grants.length - 1;
        const badgeLabel = paused
          ? "Paused"
          : grant.lastMode === "foreground"
            ? "Foreground"
            : grant.lastMode === "background"
              ? "Background"
              : "Active";
        const badgeVariant = paused
          ? "outline"
          : grant.lastMode === "background"
            ? "secondary"
            : "warning";
        return (
          <ControlRow
            key={grant.grantId}
            dot={paused ? "paused" : "active"}
            divided={!last || hasElsewhereRow || hasWaitingRow}
            data-grant-id={grant.grantId}
            lead={grantLead(grant)}
            detail={
              localResumeOnly
                ? "Resume mouse and keyboard access on the Windows PC."
                : grant.lastAction
            }
            pill={
              <Badge variant={badgeVariant} size="sm">
                {badgeLabel}
              </Badge>
            }
            actions={
              <>
                {paused && (!trusted || localResumeOnly) ? null : (
                  <Button
                    size="xs"
                    variant="outline"
                    disabled={busy}
                    onClick={() =>
                      run(paused ? "Couldn't resume" : "Couldn't pause", () =>
                        pauseComputerGrant(environmentId, grant.grantId, !paused),
                      )
                    }
                  >
                    {paused ? "Resume" : "Pause"}
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="destructive-outline"
                  disabled={busy}
                  onClick={() =>
                    run("Couldn't stop agent control", () =>
                      stopComputerGrant(environmentId, grant.grantId),
                    )
                  }
                >
                  Stop
                </Button>
                {last && otherGrants.length === 0 && totalGrants > 1 ? stopAll : null}
              </>
            }
          />
        );
      })}
      {hasElsewhereRow ? (
        <ControlRow
          dot="active"
          divided={hasWaitingRow}
          data-testid="computer-live-control-elsewhere"
          lead={`Agents in other threads control ${plural(otherGrants.length, "app or tab", "apps or tabs")}`}
          actions={stopAll}
        />
      ) : null}
      {hasWaitingRow ? (
        <ControlRow
          dot="waiting"
          divided={false}
          data-testid="computer-live-control-waiting"
          lead={
            waitingElsewhere.length === 1
              ? "An agent in another thread is waiting for your OK"
              : `Agents in ${plural(new Set(waitingElsewhere.map((r) => r.threadId)).size, "other thread", "other threads")} are waiting for your OK`
          }
          actions={
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: { environmentId, threadId: waitingElsewhere[0]!.threadId },
                })
              }
            >
              Open
            </Button>
          }
        />
      ) : null}
    </div>
  );
}

const DOT_CLASS = {
  active: "bg-warning",
  paused: "bg-muted-foreground/55",
  waiting: "bg-info",
} as const;

function ControlRow({
  dot,
  lead,
  detail,
  pill,
  actions,
  divided,
  ...rest
}: {
  readonly dot: keyof typeof DOT_CLASS;
  readonly lead: string;
  readonly detail?: string | undefined;
  readonly pill?: ReactNode;
  readonly actions: ReactNode;
  readonly divided: boolean;
  readonly "data-grant-id"?: string;
  readonly "data-testid"?: string;
}) {
  return (
    <div
      role="status"
      data-computer-control-row={dot}
      {...rest}
      className={cn(
        "flex min-w-0 items-center gap-2.5 px-3 py-1.5 text-xs max-sm:flex-wrap max-sm:gap-y-1.5",
        divided && "border-b border-border/60",
      )}
    >
      <span aria-hidden="true" className={cn("size-[7px] shrink-0 rounded-full", DOT_CLASS[dot])} />
      <span
        className={cn(
          "flex min-w-0 flex-1 items-baseline gap-1.5 max-sm:flex-col max-sm:gap-0",
          dot === "paused" && "flex-col gap-0",
        )}
      >
        <span className="truncate font-medium text-foreground max-sm:w-full max-sm:whitespace-normal max-sm:break-words">
          {lead}
        </span>
        {detail ? (
          <span
            className={cn(
              "max-w-full text-muted-foreground",
              dot === "paused" ? "wrap-anywhere" : "truncate",
            )}
            data-testid="computer-live-control-action"
          >
            {dot === "paused" ? null : "· "}
            {detail}
          </span>
        ) : null}
      </span>
      {pill}
      <span className="flex shrink-0 items-center gap-1 max-sm:order-last max-sm:basis-full max-sm:pl-[17px]">
        {actions}
      </span>
    </div>
  );
}
