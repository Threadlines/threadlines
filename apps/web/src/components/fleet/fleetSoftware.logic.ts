import type { ServerProvider, ServerProviderUpdateInput } from "@threadlines/contracts";

import {
  collectProviderUpdateCandidates,
  hasOneClickUpdateProviderCandidate,
  isProviderUpdateActive,
  type ProviderUpdateCandidate,
  providerUpdateGroupKey,
  selectProviderUpdateGroups,
} from "../ProviderUpdateLaunchNotification.logic";

export interface FleetAgent {
  readonly key: string;
  readonly provider: ServerProvider;
  readonly candidate: ProviderUpdateCandidate | undefined;
  readonly canUpdate: boolean;
}

/** The program with the latest progress and the instance offering an update can differ. */
export function fleetAgents(providers: readonly ServerProvider[]): FleetAgent[] {
  const candidates = new Map(
    collectProviderUpdateCandidates(providers).map((candidate) => [
      providerUpdateGroupKey(candidate),
      candidate,
    ]),
  );
  const visible = providers.filter(
    (provider) =>
      provider.enabled &&
      (provider.installed ||
        provider.updateState ||
        candidates.has(providerUpdateGroupKey(provider))),
  );
  return Array.from(selectProviderUpdateGroups(visible), ([key, provider]) => {
    const candidate = candidates.get(key);
    const canUpdate =
      candidate !== undefined &&
      hasOneClickUpdateProviderCandidate(candidate, providers) &&
      (!candidate.community || !!candidate.community.updateCandidate?.recipeDigest) &&
      !providers.some(
        (other) => providerUpdateGroupKey(other) === key && isProviderUpdateActive(other),
      );
    return { key, provider, candidate, canUpdate };
  });
}

/** Recheck the offer the user saw, including a community agent's exact recipe. */
export function confirmedAgentUpdate(
  offered: ProviderUpdateCandidate,
  providers: readonly ServerProvider[],
): ServerProviderUpdateInput | null {
  const group = fleetAgents(providers).find((row) => row.key === providerUpdateGroupKey(offered));
  const current = group?.candidate;
  const recipeDigest = current?.community?.updateCandidate?.recipeDigest;
  if (
    !group?.canUpdate ||
    !current ||
    current.instanceId !== offered.instanceId ||
    current.driver !== offered.driver ||
    current.version !== offered.version ||
    current.versionAdvisory.latestVersion !== offered.versionAdvisory.latestVersion ||
    current.versionAdvisory.updateCommand !== offered.versionAdvisory.updateCommand ||
    recipeDigest !== offered.community?.updateCandidate?.recipeDigest
  )
    return null;
  return {
    provider: current.driver,
    instanceId: current.instanceId,
    ...(recipeDigest ? { recipeDigest } : {}),
  };
}
