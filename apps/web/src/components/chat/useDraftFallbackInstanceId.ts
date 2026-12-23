import type { EnvironmentId, ProviderInstanceId } from "@threadlines/contracts";
import { useMemo, useState } from "react";

import type { DraftId } from "../../composerDraftStore";
import { useComputerProviders } from "../../environments/providerComputer";
import { fallbackNewThreadInstanceId } from "../../newThreadDefaults";

/** {@link fallbackNewThreadInstanceId} for the draft on screen, kept while it is open. */
export function useDraftFallbackInstanceId(
  draftId: DraftId | null,
  environmentId: EnvironmentId | null,
): ProviderInstanceId {
  const providers = useComputerProviders(environmentId);
  const [start, setStart] = useState<{
    readonly draftId: DraftId | null;
    readonly environmentId: EnvironmentId | null;
    readonly instanceId: ProviderInstanceId;
  } | null>(null);
  const current =
    start !== null && start.draftId === draftId && start.environmentId === environmentId
      ? start.instanceId
      : null;
  const instanceId = useMemo(
    () => fallbackNewThreadInstanceId(providers, current),
    [current, providers],
  );
  // Adjusting state while rendering; nothing is kept before the agents are known.
  if (providers.length > 0 && current !== instanceId) {
    setStart({ draftId, environmentId, instanceId });
  }
  return instanceId;
}
