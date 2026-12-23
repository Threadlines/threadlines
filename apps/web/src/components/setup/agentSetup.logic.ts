/**
 * The start screen's rules: which agents it lists, which projects it offers,
 * and which agent takes the first message.
 *
 * The rows cover the built-in agents' default instances only; custom instances
 * are Settings' business, though a ready one can take the message. Everything
 * here is derived from the same `deriveAgentStatus` the Providers page uses, so
 * the two never disagree about whether an agent is ready.
 *
 * @module agentSetup.logic
 */
import type {
  ProviderDriverKind,
  ProviderInstanceId,
  RecentAgentFolder,
  ServerProvider,
} from "@threadlines/contracts";
import { defaultInstanceIdForDriver } from "@threadlines/contracts";

import {
  findProjectByPath,
  inferProjectTitleFromPath,
  normalizeProjectPathForComparison,
} from "../../lib/projectPaths";
import type { ProviderInstanceEntry } from "../../providerInstances";
import { deriveAgentStatus, type AgentStatus } from "../settings/agentStatus";
import { DRIVER_OPTIONS, type ProviderClientDefinition } from "../settings/providerDriverMeta";
import type { ProviderSettingsRow } from "../settings/SettingsPanels.logic";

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

/** Installed on this computer, signed in or not. */
export function agentFound(agent: SetupAgent): boolean {
  if (agent.status.kind === "off") return agent.status.detection?.status === "found";
  return agent.status.kind !== "checking" && agent.snapshot?.installed === true;
}

/** Turned off, but on this computer: a first run turns these on. */
export function isFoundButOff(agent: SetupAgent): boolean {
  return agent.status.kind === "off" && agentFound(agent);
}

/** What a computer with no agent is offered, the free one first. */
const FIRST_AGENTS = ["opencode", "claudeAgent", "codex"];

/**
 * The agents to list while none is ready. With some on this computer: those,
 * then OpenCode, whose free models need no account. With none: the three to
 * install first.
 */
export function agentsToStartWith(agents: ReadonlyArray<SetupAgent>): ReadonlyArray<SetupAgent> {
  const found = agents.filter(agentFound);
  if (found.length === 0) {
    return FIRST_AGENTS.flatMap((kind) => agents.find((agent) => agent.driverKind === kind) ?? []);
  }
  return [
    ...found,
    ...agents.filter((agent) => agent.driverKind === "opencode" && !found.includes(agent)),
  ];
}

/**
 * A ready agent whose provider still wants a one-time answer: the data-sharing
 * choice (Muse Code's Contributor mode) the user has not made here or in the
 * provider's own app.
 */
export function hasOpenSetupChoice(provider: ServerProvider | undefined): boolean {
  const sharing = provider?.dataSharing;
  return sharing !== undefined && !sharing.acknowledged && sharing.error === undefined;
}

/** "Codex", "Codex and Claude", "Codex, Claude and OpenCode". */
export function joinNames(names: ReadonlyArray<string>): string {
  return names.length <= 1
    ? (names[0] ?? "")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]!}`;
}

export type StartProjectSource = "launch_folder" | "threadlines" | "agent_history" | "picked";

/** A folder the start screen can start a thread in. */
export interface StartProject<TProject> {
  /** The folder, however it was written: what tells two rows apart. */
  readonly key: string;
  readonly path: string;
  readonly name: string;
  /** Null for a folder that becomes a project when the thread starts. */
  readonly project: TProject | null;
  readonly from: StartProjectSource;
  /** The agent last used in it outside Threadlines, when we know. */
  readonly history: Pick<RecentAgentFolder, "agent" | "lastUsedAt"> | null;
}

export const MAX_START_PROJECTS = 4;

/**
 * The projects to pick from, best guess first: folders picked on this screen,
 * the one Threadlines was started in, projects it already has, then folders
 * used with Claude Code or Codex. One row per folder, whichever way it came up.
 * The chosen one always has a row: work elsewhere can move it down the list.
 */
export function listStartProjects<
  TProject extends { readonly cwd: string; readonly name: string },
>(input: {
  /** Newest first. */
  readonly pickedPaths: ReadonlyArray<string>;
  /** Where the server was started. Only a project it made of it counts. */
  readonly launchPath: string | null;
  /** By recent activity. */
  readonly projects: ReadonlyArray<TProject>;
  readonly folders: ReadonlyArray<RecentAgentFolder>;
  /** The key of the chosen project. */
  readonly chosenKey: string | null;
}): ReadonlyArray<StartProject<TProject>> {
  const launchProject =
    input.launchPath === null ? undefined : findProjectByPath(input.projects, input.launchPath);
  const candidates: ReadonlyArray<readonly [path: string, from: StartProjectSource]> = [
    ...input.pickedPaths.map((path) => [path, "picked"] as const),
    ...(launchProject ? [[launchProject.cwd, "launch_folder"] as const] : []),
    ...input.projects.map((project) => [project.cwd, "threadlines"] as const),
    ...input.folders.map((folder) => [folder.path, "agent_history"] as const),
  ];
  const byKey = new Map<string, (typeof candidates)[number]>();
  for (const candidate of candidates) {
    const key = normalizeProjectPathForComparison(candidate[0]);
    if (!byKey.has(key)) byKey.set(key, candidate);
  }
  const all = [...byKey];
  const listed = all.slice(0, MAX_START_PROJECTS);
  const chosen = all.findIndex(([key]) => key === input.chosenKey);
  if (chosen >= MAX_START_PROJECTS) listed[MAX_START_PROJECTS - 1] = all[chosen]!;
  return listed.map(([key, [path, from]]) => {
    const project = findProjectByPath(input.projects, path) ?? null;
    return {
      key,
      path,
      name: project?.name ?? inferProjectTitleFromPath(path),
      project,
      from,
      history:
        input.folders.find((folder) => normalizeProjectPathForComparison(folder.path) === key) ??
        null,
    };
  });
}

/**
 * The agent the first message goes to. The one picked here always wins; the
 * rest are guesses, best first, and a guess is never an agent that isn't ready
 * or, while another is, one that still has a question to answer.
 */
export function chooseStartAgent<
  TEntry extends Pick<ProviderInstanceEntry, "instanceId" | "snapshot">,
>(input: {
  readonly ready: ReadonlyArray<TEntry>;
  readonly picked: ProviderInstanceId | null;
  /** The user's default, the last one used, the one this folder was used with. */
  readonly guesses: ReadonlyArray<ProviderInstanceId | null | undefined>;
}): TEntry | null {
  const { ready } = input;
  const picked = ready.find((entry) => entry.instanceId === input.picked);
  if (picked) return picked;
  const settled = ready.filter((entry) => !hasOpenSetupChoice(entry.snapshot));
  const guesses = input.guesses.flatMap(
    (instanceId) => settled.find((entry) => entry.instanceId === instanceId) ?? [],
  );
  return guesses[0] ?? settled[0] ?? ready[0] ?? null;
}
