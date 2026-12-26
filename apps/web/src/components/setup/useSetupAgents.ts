/**
 * The start screen's agents, and what it does to them: turns on the ones a
 * first run finds, turns one on by hand, installs one, and turns off the ones a
 * first run leaves missing.
 *
 * @module useSetupAgents
 */
import type { ProviderDriverKind, ServerSettings } from "@threadlines/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { updateSettingsAndPersist, useSettings } from "../../hooks/useSettings";
import { getServerConfig, useServerProviders } from "../../rpc/serverState";
import { startProviderInstall } from "../settings/ProviderInstallAction";
import {
  buildProviderEnablementPatch,
  deriveMaintainedProviderRows,
  isProviderSwitchUntouched,
} from "../settings/providerEnablement";
import { failureNotice, toastManager } from "../ui/toast";
import { deriveSetupAgents, isFoundButOff, type SetupAgent } from "./agentSetup.logic";

/** How long a click on Install waits for the check to say how to install it. */
const INSTALL_COMMAND_WAIT_MS = 30_000;

let lastWrite: Promise<unknown> = Promise.resolve();

/**
 * Turns the agents `wants` picks on or off, one write at a time: a write
 * carries every agent's settings, so one built before the last was saved would
 * undo it. They are picked when it is the write's turn, as they are by then.
 */
function setAgentsEnabled(
  enabled: boolean,
  wants: (agent: SetupAgent, settings: ServerSettings) => boolean,
): Promise<void> {
  const write = lastWrite.then(async () => {
    const config = getServerConfig();
    if (!config) return;
    const { settings, providers } = config;
    const patch = buildProviderEnablementPatch({
      settings,
      changes: deriveSetupAgents({ rows: deriveMaintainedProviderRows(settings), providers })
        .filter((agent) => wants(agent, settings))
        .map(({ row }) => ({ row, enabled })),
    });
    if (Object.keys(patch).length === 0) return;
    await updateSettingsAndPersist(patch, { optimistic: false });
  });
  lastWrite = write.catch(() => {});
  return write;
}

/** What a click is still waiting for, until the agent's own status shows it. */
export type PendingAgentStep = "turningOn" | "startingInstall";

export function useSetupAgents(options: {
  /** Turn on what is found. Only on a first run, once its settings are known. */
  readonly turnOnFound: boolean;
}) {
  const { turnOnFound } = options;
  const settings = useSettings();
  const providers = useServerProviders();
  const rows = useMemo(() => deriveMaintainedProviderRows(settings), [settings]);
  const agents = useMemo(() => deriveSetupAgents({ rows, providers }), [rows, providers]);
  const [steps, setSteps] = useState<ReadonlyMap<ProviderDriverKind, PendingAgentStep>>(new Map());
  /** Agents to install once their check offers a command. */
  const awaitedInstalls = useRef(new Set<ProviderDriverKind>());
  /** Every agent Install was clicked for, however that went. */
  const askedToInstall = useRef(new Set<ProviderDriverKind>());

  const setStep = useCallback(
    (kinds: ReadonlyArray<ProviderDriverKind>, step: PendingAgentStep | null) => {
      setSteps((current) => {
        const next = new Map(current);
        for (const kind of kinds) {
          if (step === null) next.delete(kind);
          else next.set(kind, step);
        }
        return next;
      });
    },
    [],
  );

  const startInstall = useCallback(
    (agent: SetupAgent) => {
      setStep([agent.driverKind], "startingInstall");
      void startProviderInstall({
        instanceId: agent.row.instanceId,
        driverKind: agent.driverKind,
        displayName: agent.definition.label,
      }).finally(() => setStep([agent.driverKind], null));
    },
    [setStep],
  );

  const turnOnByHand = useCallback(
    async (agent: SetupAgent, step: PendingAgentStep) => {
      setStep([agent.driverKind], step);
      try {
        await setAgentsEnabled(true, ({ driverKind }) => driverKind === agent.driverKind);
      } catch (error) {
        awaitedInstalls.current.delete(agent.driverKind);
        setStep([agent.driverKind], null);
        toastManager.add(
          failureNotice({ title: `Couldn't turn on ${agent.definition.label}`, error }),
        );
        return;
      }
      if (step === "turningOn") setStep([agent.driverKind], null);
    },
    [setStep],
  );

  const install = useCallback(
    (agent: SetupAgent) => {
      askedToInstall.current.add(agent.driverKind);
      if (agent.status.kind === "notInstalled" && agent.status.install) {
        startInstall(agent);
        return;
      }
      // An agent that is off only says how to install it after its first check.
      awaitedInstalls.current.add(agent.driverKind);
      window.setTimeout(() => {
        if (awaitedInstalls.current.delete(agent.driverKind)) setStep([agent.driverKind], null);
      }, INSTALL_COMMAND_WAIT_MS);
      void turnOnByHand(agent, "startingInstall");
    },
    [setStep, startInstall, turnOnByHand],
  );

  useEffect(() => {
    for (const kind of awaitedInstalls.current) {
      const agent = agents.find((candidate) => candidate.driverKind === kind);
      const status = agent?.status;
      // The first completed check can come before the install command does.
      if (
        !agent ||
        status?.kind === "off" ||
        status?.kind === "checking" ||
        (status?.kind === "notInstalled" && !status.install && !status.blocker)
      ) {
        continue;
      }
      awaitedInstalls.current.delete(kind);
      if (status?.kind === "notInstalled" && status.install) startInstall(agent);
      else setStep([kind], null);
    }
  }, [agents, setStep, startInstall]);

  // Only one nobody has switched. An agent that was turned off, before setup or
  // after setup turned it on, stays off.
  const [turnOnFailed, setTurnOnFailed] = useState(false);
  const toTurnOn = useMemo(
    () =>
      turnOnFound && !turnOnFailed
        ? agents.filter(
            (agent) => isFoundButOff(agent) && isProviderSwitchUntouched(settings, agent.row),
          )
        : [],
    [agents, settings, turnOnFailed, turnOnFound],
  );
  const askedToTurnOn = useRef(new Set<ProviderDriverKind>());
  useEffect(() => {
    const next = new Set(
      toTurnOn
        .map((agent) => agent.driverKind)
        .filter((driverKind) => !askedToTurnOn.current.has(driverKind)),
    );
    if (next.size === 0) return;
    for (const driverKind of next) askedToTurnOn.current.add(driverKind);
    // When it can't be saved, their rows stay, each with a Turn on button.
    void setAgentsEnabled(
      true,
      ({ driverKind, row }, latest) =>
        next.has(driverKind) && isProviderSwitchUntouched(latest, row),
    ).catch(() => setTurnOnFailed(true));
  }, [toTurnOn]);

  /**
   * Turns off the agents that are on by default but not on this computer, so
   * they don't ask to be installed everywhere else. One somebody turned on, or
   * tried to install, is theirs to turn off.
   */
  const turnOffMissing = useCallback(() => {
    void setAgentsEnabled(
      false,
      ({ driverKind, row, status }, latest) =>
        status.kind === "notInstalled" &&
        (status.install === null || status.install.status === "idle") &&
        !askedToInstall.current.has(driverKind) &&
        isProviderSwitchUntouched(latest, row) &&
        row.isDirty !== true,
    ).catch(() => {});
  }, []);

  const pending = useMemo(
    () =>
      new Map<ProviderDriverKind, PendingAgentStep>([
        ...toTurnOn.map((agent) => [agent.driverKind, "turningOn"] as const),
        ...steps,
      ]),
    [steps, toTurnOn],
  );

  return {
    agents,
    providers,
    pending,
    install,
    turnOn: useCallback(
      (agent: SetupAgent) => void turnOnByHand(agent, "turningOn"),
      [turnOnByHand],
    ),
    turnOffMissing,
  };
}
