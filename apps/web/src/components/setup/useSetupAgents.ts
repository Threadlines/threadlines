/**
 * The start screen's agents, and the three things it does to them: turns on
 * the ones a first run finds, turns one on by hand, and installs one.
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
import type { ProviderSettingsRow } from "../settings/SettingsPanels.logic";
import { failureNotice, toastManager } from "../ui/toast";
import { deriveSetupAgents, isFoundButOff, type SetupAgent } from "./agentSetup.logic";

/** How long a click on Install waits for the check to say how to install it. */
const INSTALL_COMMAND_WAIT_MS = 30_000;

let lastWrite: Promise<unknown> = Promise.resolve();

/**
 * Turns agents on or off, one write at a time: a write carries every agent's
 * settings, so one built before the last was saved would undo it.
 */
function setAgentsEnabled(
  enabled: boolean,
  agents: ReadonlyArray<SetupAgent>,
  wants: (row: ProviderSettingsRow, settings: ServerSettings) => boolean = () => true,
): Promise<void> {
  const instanceIds = new Set(agents.map((agent) => agent.row.instanceId));
  const write = lastWrite.then(async () => {
    const settings = getServerConfig()?.settings;
    if (!settings) return;
    const patch = buildProviderEnablementPatch({
      settings,
      changes: deriveMaintainedProviderRows(settings)
        .filter((row) => instanceIds.has(row.instanceId) && wants(row, settings))
        .map((row) => ({ row, enabled })),
    });
    if (Object.keys(patch).length === 0) return;
    await updateSettingsAndPersist(patch, { optimistic: false });
  });
  lastWrite = write.catch(() => {});
  return write;
}

/**
 * Turns off the agents that are on by default but not on this computer, so
 * they don't ask to be installed everywhere else. One somebody turned on is
 * theirs to turn off.
 */
export function turnOffMissingAgents(agents: ReadonlyArray<SetupAgent>): void {
  void setAgentsEnabled(
    false,
    agents.filter((agent) => agent.status.kind === "notInstalled"),
    (row, settings) => isProviderSwitchUntouched(settings, row) && row.isDirty !== true,
  ).catch(() => {});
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
        await setAgentsEnabled(true, [agent]);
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
        (status?.kind === "notInstalled" && !status.install)
      ) {
        continue;
      }
      awaitedInstalls.current.delete(kind);
      if (status?.kind === "notInstalled") startInstall(agent);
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
    const next = toTurnOn.filter((agent) => !askedToTurnOn.current.has(agent.driverKind));
    if (next.length === 0) return;
    for (const agent of next) askedToTurnOn.current.add(agent.driverKind);
    // When it can't be saved, their rows stay, each with a Turn on button.
    void setAgentsEnabled(true, next, (row, latest) =>
      isProviderSwitchUntouched(latest, row),
    ).catch(() => setTurnOnFailed(true));
  }, [toTurnOn]);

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
  };
}
