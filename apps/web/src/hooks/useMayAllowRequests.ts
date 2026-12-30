import type { EnvironmentId } from "@threadlines/contracts";

import { usePrimaryEnvironmentId } from "../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../environments/runtime";
import { useServerMayAllowRequests } from "../rpc/serverState";

/**
 * Whether this app may approve what a computer's agents ask for and raise a
 * chat's access there (ServerConfig.mayAllowRequests). The server decides; this
 * only keeps the app from offering what it would refuse.
 */
export function useMayAllowRequests(environmentId: EnvironmentId): boolean {
  const isPrimary = environmentId === usePrimaryEnvironmentId();
  const primaryMayAllow = useServerMayAllowRequests();
  const linkedMayAllow = useSavedEnvironmentRuntimeStore(
    (state) => isPrimary || state.byId[environmentId]?.serverConfig?.mayAllowRequests !== false,
  );
  return isPrimary ? primaryMayAllow : linkedMayAllow;
}
