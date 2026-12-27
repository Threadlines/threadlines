import type { ProviderDriverKind, ProviderInstanceId } from "@threadlines/contracts";
import { Link } from "@tanstack/react-router";
import { useCallback, useEffect, useState } from "react";

import { useServerProviders } from "../../rpc/serverState";
import { useProviderUpdateRunner } from "../settings/useProviderUpdateRunner";
import { agentsToStartWith, hasOpenSetupChoice, type SetupAgent } from "../setup/agentSetup.logic";
import { SetupAgentRow } from "../setup/SetupAgentRow";
import { useSetupAgents } from "../setup/useSetupAgents";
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
import { type SecondAgentPurpose, useSecondAgentDialogStore } from "./secondAgentDialogStore";

/**
 * Installs or signs in to another agent without leaving the thread, with the
 * start screen's own rows, to check the last answer or to take over from an
 * agent that can't go on. Asking it is a click of its own: an agent getting
 * ready sends nothing.
 */
export function AddSecondAgentDialog({
  open,
  onOpenChange,
  ownDriver,
  purpose = "check",
  stopsCommands = false,
  onAsk,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** The agent that answered, or that stopped: not offered again. */
  readonly ownDriver: ProviderDriverKind | undefined;
  readonly purpose?: SecondAgentPurpose;
  /** The agent that stopped left commands running, which end with its session. */
  readonly stopsCommands?: boolean;
  readonly onAsk: (instanceId: ProviderInstanceId) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogPopup className="max-w-md" data-testid="add-second-agent">
        <AddSecondAgent
          ownDriver={ownDriver}
          purpose={purpose}
          stopsCommands={stopsCommands}
          onAsk={onAsk}
          onLeave={() => onOpenChange(false)}
        />
      </DialogPopup>
    </Dialog>
  );
}

function AddSecondAgent({
  ownDriver,
  purpose,
  stopsCommands,
  onAsk,
  onLeave,
}: {
  readonly ownDriver: ProviderDriverKind | undefined;
  readonly purpose: SecondAgentPurpose;
  readonly stopsCommands: boolean;
  readonly onAsk: (instanceId: ProviderInstanceId) => void;
  readonly onLeave: () => void;
}) {
  const { agents, pending, install, turnOn } = useSetupAgents({ turnOnFound: false });
  useEffect(() => {
    useSecondAgentDialogStore.setState({ isOnScreen: true });
    return () => useSecondAgentDialogStore.setState({ isOnScreen: false });
  }, []);
  const updateRunner = useProviderUpdateRunner(useServerProviders());
  // The rows chosen when it opened stay: an agent getting ready must not
  // move the one next to it.
  const others = agents.filter((agent) => agent.driverKind !== ownDriver);
  const [listedKinds] = useState(() => {
    const first = agentsToStartWith(others);
    const more = others.filter(
      (agent) =>
        ["claudeAgent", "codex", "opencode"].includes(agent.driverKind) && !first.includes(agent),
    );
    return new Set([...first, ...more].map((agent) => agent.driverKind));
  });
  const listed = others.filter((agent) => listedKinds.has(agent.driverKind));
  const [signingIn, setSigningIn] = useState<ReadonlySet<ProviderDriverKind>>(new Set());
  const reportSigningIn = useCallback((driverKind: ProviderDriverKind, isSigningIn: boolean) => {
    setSigningIn((current) => {
      const next = new Set(current);
      if (isSigningIn) next.add(driverKind);
      else next.delete(driverKind);
      return next;
    });
  }, []);
  const isReady = (agent: SetupAgent) =>
    agent.status.kind === "ready" && !hasOpenSetupChoice(agent.snapshot);
  const allReady = listed.filter(isReady);
  const ready = allReady[0] ?? null;
  const isWorking = signingIn.size + pending.size > 0;
  const primary = ready || isWorking ? null : (listed[0] ?? null);
  const continues = purpose === "continue";
  return (
    <>
      <DialogHeader>
        <DialogTitle>{continues ? "Use another agent" : "Add a second agent"}</DialogTitle>
        <DialogDescription>
          {continues
            ? "It gets a recap of this thread and picks up where you left off. You only need one."
            : "It reads this thread and checks the last answer. You only need one."}
        </DialogDescription>
      </DialogHeader>
      <DialogPanel>
        {listed.map((agent) => (
          <SetupAgentRow
            key={agent.driverKind}
            agent={agent}
            updateControls={updateRunner.controlsFor(agent.snapshot)}
            isPrimary={agent === primary}
            pendingStep={pending.get(agent.driverKind) ?? null}
            onInstall={install}
            onTurnOn={turnOn}
            onSigningIn={reportSigningIn}
          />
        ))}
        {continues && stopsCommands ? (
          <p className="mt-3 text-xs text-muted-foreground">
            Commands still running in this thread will stop.
          </p>
        ) : null}
        {ready && !continues ? (
          <p className="mt-3 text-xs text-muted-foreground">
            {ready.definition.label} joins this thread. After that, you can't revert messages here.
          </p>
        ) : null}
      </DialogPanel>
      {/* Two or more long buttons don't fit beside each other. */}
      <DialogFooter
        className={
          continues && allReady.length > 1 ? "sm:flex-col-reverse sm:items-stretch" : undefined
        }
      >
        <Button variant="ghost" render={<Link to="/settings/providers" onClick={onLeave} />}>
          All agents in Settings
        </Button>
        {continues && allReady.length > 0 ? (
          // It takes over the thread, so the user says which one. Stacked, the last is on top.
          allReady.toReversed().map((agent) => (
            <Button
              key={agent.driverKind}
              variant={agent === ready ? "default" : "outline"}
              onClick={() => onAsk(agent.row.instanceId)}
            >
              Continue with {agent.definition.label}
            </Button>
          ))
        ) : (
          <Button disabled={ready === null} onClick={() => ready && onAsk(ready.row.instanceId)}>
            {continues
              ? "Continue"
              : ready
                ? `Ask ${ready.definition.label} to check this`
                : "Ask it to check this"}
          </Button>
        )}
      </DialogFooter>
    </>
  );
}
