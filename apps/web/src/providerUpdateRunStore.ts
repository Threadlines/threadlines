/**
 * The agent update run in progress on the computer whose agents this window
 * shows, shared by everything that starts updates (the launch notice,
 * Settings, setup) and the progress notice that reports on them.
 *
 * `ProviderUpdateProgress` keeps it in step with the server; callers that ask
 * for an update say so first with `trackProviderUpdates`, so a run they start
 * is followed even if it finishes between two server snapshots.
 *
 * @module providerUpdateRunStore
 */
import type {
  ServerProvider,
  ServerProviderUpdateBlockerResolutionResult,
} from "@threadlines/contracts";
import { create } from "zustand";

import {
  advanceProviderUpdateRun,
  failProviderUpdateRunStart,
  isProviderUpdateActive,
  isProviderUpdateCandidate,
  joinProviderUpdateRun,
  providerUpdateGroupKey,
  type ProviderUpdateRun,
} from "./components/ProviderUpdateLaunchNotification.logic";
import { ensureLocalApi } from "./localApi";
import { applyProvidersUpdated, getServerConfig } from "./rpc/serverState";
import { describeUnknownError, isRetryableRequestFailure } from "./rpc/transportError";

export interface ProviderUpdateBlockerResolutionEntry {
  readonly environmentId: string;
  readonly group: string;
}

interface ProviderUpdateRunState {
  readonly run: ProviderUpdateRun | null;
  /** A notice already on screen (the launch prompt or a failed notice) for the run's progress to take over. */
  readonly adoptNoticeId: string | null;
  /**
   * Update groups currently stopping blocking processes (Windows `claude.exe`)
   * before retrying the update. Shared across Settings, setup, and toasts so
   * every surface shows "Stopping Claude" instead of falsely spinning "Updating".
   */
  readonly resolvingBlockers: ReadonlyArray<ProviderUpdateBlockerResolutionEntry>;
}

export const useProviderUpdateRunStore = create<ProviderUpdateRunState>(() => ({
  run: null,
  adoptNoticeId: null,
  resolvingBlockers: [],
}));

export function isResolvingProviderUpdateBlockers(
  entries: ReadonlyArray<ProviderUpdateBlockerResolutionEntry>,
  environmentId: string | null,
  group: string,
): boolean {
  if (!environmentId) return false;
  return entries.some((entry) => entry.environmentId === environmentId && entry.group === group);
}

function beginProviderUpdateBlockerResolution(environmentId: string, group: string): boolean {
  const { resolvingBlockers } = useProviderUpdateRunStore.getState();
  if (isResolvingProviderUpdateBlockers(resolvingBlockers, environmentId, group)) {
    return false;
  }
  useProviderUpdateRunStore.setState({
    resolvingBlockers: [...resolvingBlockers, { environmentId, group }],
  });
  return true;
}

function endProviderUpdateBlockerResolution(environmentId: string, group: string): void {
  useProviderUpdateRunStore.setState((state) => {
    const next = state.resolvingBlockers.filter(
      (entry) => !(entry.environmentId === environmentId && entry.group === group),
    );
    return next.length === state.resolvingBlockers.length ? state : { resolvingBlockers: next };
  });
}

/** Brings the run up to date with a provider snapshot from `environmentId`, and returns it. */
export function syncProviderUpdateRun(
  environmentId: string,
  providers: ReadonlyArray<ServerProvider>,
): ProviderUpdateRun | null {
  const { run, resolvingBlockers } = useProviderUpdateRunStore.getState();
  const resolvingGroups = new Set(
    resolvingBlockers
      .filter((entry) => entry.environmentId === environmentId)
      .map((entry) => entry.group),
  );
  const next = advanceProviderUpdateRun(
    run,
    environmentId,
    providers,
    resolvingGroups.size > 0 ? resolvingGroups : undefined,
  );
  if (next !== run) useProviderUpdateRunStore.setState({ run: next });
  return next;
}

/** What a caller that started updates reports back with. */
export interface ProviderUpdateTracking {
  /** The request for `key` failed; `error` says whether it surely never arrived. */
  readonly reportStartFailure: (key: string, error: unknown) => void;
}

/**
 * Call just before asking the server to update agents (by update group key).
 * `noticeId` hands over a notice already on screen to show the progress.
 */
export function trackProviderUpdates(
  keys: ReadonlyArray<string>,
  options?: { readonly noticeId?: string },
): ProviderUpdateTracking {
  const config = getServerConfig();
  if (!config) return { reportStartFailure: () => undefined };
  const environmentId = config.environment.environmentId;
  const run = joinProviderUpdateRun(
    useProviderUpdateRunStore.getState().run,
    environmentId,
    config.providers,
    keys,
  );
  useProviderUpdateRunStore.setState(({ adoptNoticeId }) => ({
    run,
    adoptNoticeId: options?.noticeId ?? adoptNoticeId,
  }));
  const attempts = new Map(run.members.map((member) => [member.key, member.attempt]));
  return {
    reportStartFailure: (key, error) => {
      const attempt = attempts.get(key);
      if (attempt === undefined) return;
      const message = describeUnknownError(error) || "The update couldn't start.";
      useProviderUpdateRunStore.setState((state) => ({
        run: failProviderUpdateRunStart(state.run, {
          environmentId,
          key,
          attempt,
          message,
          // A dropped connection or a timeout says nothing about whether the
          // server got the request; only a rejection does.
          uncertain: isRetryableRequestFailure(error),
        }),
      }));
    },
  };
}

/** Takes the notice handed over for the run's progress, if there is one. */
export function takeProviderUpdateNotice(): string | null {
  const { adoptNoticeId } = useProviderUpdateRunStore.getState();
  if (adoptNoticeId !== null) useProviderUpdateRunStore.setState({ adoptNoticeId: null });
  return adoptNoticeId;
}

/** Ends the run once its result has been shown. */
export function endProviderUpdateRun(): void {
  useProviderUpdateRunStore.setState({ run: null, adoptNoticeId: null });
}

/** Clears run and blocker-resolution state between tests. */
export function resetProviderUpdateRunStoreForTests(): void {
  useProviderUpdateRunStore.setState({ run: null, adoptNoticeId: null, resolvingBlockers: [] });
}

export interface StopProviderUpdateBlockersAndUpdateOptions {
  /** Notice already on screen to hand over to the update run once blockers clear. */
  readonly getNoticeId?: () => string | undefined;
  readonly onStopping?: () => void;
  /** Called instead of stopping processes when the provider is already updated or updating. */
  readonly onStale?: () => void;
  readonly onRemaining?: (result: ServerProviderUpdateBlockerResolutionResult) => void;
  readonly onError?: (error: unknown) => void;
}

/**
 * Stops blocking processes (Windows `claude.exe`) for `candidate`, then
 * immediately starts the update if no blockers remain. Shared by Settings,
 * setup, and progress toasts so all surfaces show "Stopping Claude" rather than
 * spinning "Updating", then transition straight into the update without a gap.
 */
export async function stopProviderUpdateBlockersAndUpdate(
  candidate: Pick<ServerProvider, "driver" | "instanceId" | "community">,
  options?: StopProviderUpdateBlockersAndUpdateOptions,
): Promise<void> {
  const config = getServerConfig();
  if (!config) return;
  const environmentId = config.environment.environmentId;
  const group = providerUpdateGroupKey(candidate);
  const liveProvider = config.providers.find(
    (provider) => provider.instanceId === candidate.instanceId,
  );
  if (
    !liveProvider ||
    !isProviderUpdateCandidate(liveProvider) ||
    isProviderUpdateActive(liveProvider)
  ) {
    options?.onStale?.();
    return;
  }
  if (!beginProviderUpdateBlockerResolution(environmentId, group)) return;

  options?.onStopping?.();

  let handedOffToUpdate = false;
  try {
    const result = await ensureLocalApi().server.resolveProviderUpdateBlockers({
      provider: candidate.driver,
      instanceId: candidate.instanceId,
    });
    if (getServerConfig()?.environment.environmentId !== environmentId) {
      return;
    }
    if (Array.isArray(result.providers) && result.providers.length > 0) {
      applyProvidersUpdated({ providers: result.providers });
    }
    if (result.remainingProcessCount > 0) {
      options?.onRemaining?.(result);
      return;
    }

    const recipeDigest = candidate.community?.updateCandidate?.recipeDigest;
    const noticeId = options?.getNoticeId?.();
    // Register the update run before clearing `resolvingBlockers` so controls
    // move directly from "Stopping Claude" to "Updating" without a frame flash.
    const tracking = trackProviderUpdates([group], noticeId ? { noticeId } : undefined);
    handedOffToUpdate = true;
    endProviderUpdateBlockerResolution(environmentId, group);

    ensureLocalApi()
      .server.updateProvider({
        provider: candidate.driver,
        instanceId: candidate.instanceId,
        ...(recipeDigest ? { recipeDigest } : {}),
      })
      .catch((error: unknown) => {
        tracking.reportStartFailure(group, error);
      });
  } catch (error) {
    if (getServerConfig()?.environment.environmentId === environmentId) {
      options?.onError?.(error);
    }
  } finally {
    if (!handedOffToUpdate) {
      endProviderUpdateBlockerResolution(environmentId, group);
    }
  }
}
