/**
 * The setup screen's rules: which agents start picked, when Connect is
 * skipped, when each step may continue, and what Continue writes.
 *
 * Setup manages the built-in agents' default instances only; custom
 * instances are Settings' business. Everything here is derived from the same
 * `deriveAgentStatus` the Providers page uses, so the two never disagree about
 * whether an agent is ready.
 *
 * @module agentSetup.logic
 */
import type { ProviderDriverKind, ServerProvider } from "@threadlines/contracts";
import { defaultInstanceIdForDriver } from "@threadlines/contracts";

import { deriveAgentStatus, isAgentReady, type AgentStatus } from "../settings/agentStatus";
import type { ProviderEnablementChange } from "../settings/providerEnablement";
import { DRIVER_OPTIONS, type ProviderClientDefinition } from "../settings/providerDriverMeta";
import type { ProviderSettingsRow } from "../settings/SettingsPanels.logic";

export type SetupStep = "agents" | "connect" | "folder";

const SETUP_STEPS: ReadonlyArray<SetupStep> = ["agents", "connect", "folder"];

export function parseSetupStep(value: unknown): SetupStep | null {
  return typeof value === "string" && (SETUP_STEPS as ReadonlyArray<string>).includes(value)
    ? (value as SetupStep)
    : null;
}

export interface SetupAgent {
  readonly driverKind: ProviderDriverKind;
  readonly definition: ProviderClientDefinition;
  /** The driver's default instance, as Settings lists it. */
  readonly row: ProviderSettingsRow;
  readonly snapshot: ServerProvider | undefined;
  readonly status: AgentStatus;
}

/** The built-in agents, in the order Settings lists them. */
export function deriveSetupAgents(input: {
  readonly rows: ReadonlyArray<ProviderSettingsRow>;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ReadonlyArray<SetupAgent> {
  return DRIVER_OPTIONS.flatMap((definition) => {
    const instanceId = defaultInstanceIdForDriver(definition.value);
    const row = input.rows.find((candidate) => candidate.instanceId === instanceId);
    if (!row) return [];
    const snapshot = input.providers.find((provider) => provider.instanceId === instanceId);
    return [
      {
        driverKind: definition.value,
        definition,
        row,
        snapshot,
        status: deriveAgentStatus({
          enabled: row.instance.enabled ?? true,
          driverKind: definition.value,
          snapshot,
        }),
      },
    ];
  });
}

/**
 * The agents that start picked: everything on this computer. Turned-on agents
 * count when the full check found them installed (signed in or not);
 * turned-off ones when the file-only look found them.
 *
 * Returns null while a turned-on agent is still being checked, because a
 * provisional snapshot cannot say whether it is installed. `force` (after a
 * bounded wait) answers without those: they join the picks if the check finds
 * them.
 */
export function deriveInitialPicks(
  agents: ReadonlyArray<SetupAgent>,
  options: { readonly force?: boolean } = {},
): ReadonlySet<ProviderDriverKind> | null {
  if (!options.force && agents.some((agent) => agent.status.kind === "checking")) {
    return null;
  }
  return new Set(
    agents
      .filter((agent) => {
        switch (agent.status.kind) {
          case "off":
            return agent.status.detection?.status === "found";
          case "checking":
          case "notInstalled":
            return false;
          default:
            return true;
        }
      })
      .map((agent) => agent.driverKind),
  );
}

export function agentFound(agent: SetupAgent): boolean {
  if (agent.status.kind === "off") return agent.status.detection?.status === "found";
  return agent.status.kind !== "checking" && agent.snapshot?.installed === true;
}

export function quickInstallAgents(agents: ReadonlyArray<SetupAgent>) {
  return ["opencode", "codex", "claudeAgent"].flatMap((kind) => {
    const agent = agents.find((candidate) => candidate.driverKind === kind);
    return agent && (agent.status.kind === "off" || agent.status.kind === "notInstalled")
      ? [agent]
      : [];
  });
}

function pickedAgents(
  agents: ReadonlyArray<SetupAgent>,
  picks: ReadonlySet<ProviderDriverKind>,
): ReadonlyArray<SetupAgent> {
  return agents.filter((agent) => picks.has(agent.driverKind));
}

/**
 * A ready agent whose provider still wants a one-time answer on Connect: the
 * data-sharing choice (Muse Code's Contributor mode) the user has not made
 * here or in the provider's own app.
 */
export function hasOpenSetupChoice(agent: SetupAgent): boolean {
  const sharing = agent.snapshot?.dataSharing;
  return sharing !== undefined && !sharing.acknowledged && sharing.error === undefined;
}

/**
 * Where Continue on the Agents step goes, judged at the moment of the click.
 * Connect is skipped when an agent already works and no ready one has a choice
 * left to ask, unless the user picked an agent that still needs connecting.
 *
 * `scanPicks` are the agents setup picked by itself on a first run. One of
 * those that isn't ready doesn't hold up the others: the Folder step says it
 * still needs sign-in.
 */
export function stepAfterAgents(
  agents: ReadonlyArray<SetupAgent>,
  picks: ReadonlySet<ProviderDriverKind>,
  scanPicks: ReadonlySet<ProviderDriverKind> = new Set(),
): "connect" | "folder" {
  const picked = pickedAgents(agents, picks);
  const ready = picked.filter((agent) => isAgentReady(agent.status));
  return ready.length > 0 &&
    !ready.some(hasOpenSetupChoice) &&
    picked.every((agent) => isAgentReady(agent.status) || scanPicks.has(agent.driverKind))
    ? "folder"
    : "connect";
}

/**
 * What the Folder step says about picked agents that are still signed out,
 * once another one works; null when there is nothing to say.
 */
export function describeUnfinishedPicks(
  agents: ReadonlyArray<SetupAgent>,
  picks: ReadonlySet<ProviderDriverKind>,
): string | null {
  const names = pickedAgents(agents, picks)
    .filter((agent) => agent.status.kind === "needsSignIn")
    .map((agent) => agent.definition.label);
  if (names.length === 0 || countReadyPicks(agents, picks) === 0) return null;
  return `${joinNames(names)} ${
    names.length === 1 ? "isn't" : "aren't"
  } signed in yet. You can sign in later in Settings.`;
}

export function countReadyPicks(
  agents: ReadonlyArray<SetupAgent>,
  picks: ReadonlySet<ProviderDriverKind>,
): number {
  return pickedAgents(agents, picks).filter((agent) => isAgentReady(agent.status)).length;
}

/**
 * The on/off writes Continue makes: picked agents on, the rest off. Agents
 * already in the right state produce no write. On a first run, an agent still
 * being checked keeps its setting: nobody has seen yet whether it is here.
 */
export function setupEnablementChanges(
  agents: ReadonlyArray<SetupAgent>,
  picks: ReadonlySet<ProviderDriverKind>,
  options: { readonly keepUnchecked?: boolean } = {},
): ReadonlyArray<ProviderEnablementChange> {
  return agents.flatMap((agent) => {
    const enabled = picks.has(agent.driverKind);
    return !enabled && options.keepUnchecked && agent.status.kind === "checking"
      ? []
      : [{ row: agent.row, enabled }];
  });
}

/** "Codex", "Codex and Claude", "Codex, Claude and OpenCode". */
export function joinNames(names: ReadonlyArray<string>): string {
  return names.length === 1
    ? names[0]!
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
}

/** The first sentence on the Agents step, naming what the scan found. */
export function describeFoundAgents(input: {
  readonly found: ReadonlyArray<string>;
  readonly computer: string;
}): string {
  const { found, computer } = input;
  if (found.length === 0) {
    return `We didn't find any agents on ${computer}. Pick an agent to install or connect.`;
  }
  return `Pick as many as you like. We found ${joinNames(found)} on ${computer} and picked ${
    found.length === 1 ? "it" : "them"
  } for you.`;
}
