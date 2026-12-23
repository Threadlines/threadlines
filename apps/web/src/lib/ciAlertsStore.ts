/**
 * What the app knows of failed CI runs: all the startup code carries of it,
 * for the CI button and its dot. Filled by ciAlerts.ts, which loads after
 * first paint.
 */
import type { CiFailure, CiWatchedRepository } from "@threadlines/contracts";
import { create } from "zustand";

import { usePrimaryEnvironmentDescriptor } from "../environments/primary";
import { useSavedEnvironmentRuntimeStore } from "../environments/runtime";

export interface CiAlertsView {
  /** What is still broken, once however many computers report it, newest first. */
  readonly failures: ReadonlyArray<CiFailure>;
  readonly repositories: ReadonlyArray<
    Pick<CiWatchedRepository, "host" | "repository" | "enabled">
  >;
}

export const useCiAlertsStore = create<CiAlertsView>(() => ({ failures: [], repositories: [] }));

export function useUnseenCiFailureCount(): number {
  return useCiAlertsStore((state) => state.failures.filter((failure) => !failure.seen).length);
}

/** Whether a connected computer's server has the CI page. */
export function useCiAvailable(): boolean {
  const onPrimary = usePrimaryEnvironmentDescriptor()?.capabilities.ci === true;
  const onAnother = useSavedEnvironmentRuntimeStore((state) =>
    Object.values(state.byId).some(
      (runtime) =>
        runtime?.connectionState === "connected" && runtime.descriptor?.capabilities.ci === true,
    ),
  );
  return onPrimary || onAnother;
}
