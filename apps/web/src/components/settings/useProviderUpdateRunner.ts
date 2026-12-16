/**
 * One-click provider updates, for every surface that offers Update next to an
 * agent: the Providers settings page and the setup screen.
 *
 * Starting an update is one RPC; progress then arrives on the provider
 * snapshot's `updateState`, and the run's notice reports it wherever the user
 * goes (`ProviderUpdateProgress`). This hook only tracks the gap between the
 * click and the server's first word, plus the Windows "Claude is still
 * running" recovery that stops the processes holding the binary.
 *
 * @module useProviderUpdateRunner
 */
import { type ServerProvider } from "@threadlines/contracts";
import { useCallback, useMemo, useState } from "react";

import { ensureLocalApi } from "../../localApi";
import {
  isResolvingProviderUpdateBlockers,
  stopProviderUpdateBlockersAndUpdate,
  trackProviderUpdates,
  useProviderUpdateRunStore,
} from "../../providerUpdateRunStore";
import { useServerConfig } from "../../rpc/serverState";
import {
  canOneClickUpdateProviderCandidate,
  collectProviderUpdateCandidates,
  hasOneClickUpdateProviderCandidate,
  isProviderUpdateActive,
  isProviderUpdateRunMemberActive,
  type ProviderUpdateCandidate,
  providerUpdateGroupKey,
} from "../ProviderUpdateLaunchNotification.logic";
import { failureNotice, toastManager } from "../ui/toast";

function withMember<T>(set: ReadonlySet<T>, member: T): ReadonlySet<T> {
  return set.has(member) ? set : new Set(set).add(member);
}

function withoutMember<T>(set: ReadonlySet<T>, member: T): ReadonlySet<T> {
  if (!set.has(member)) return set;
  const next = new Set(set);
  next.delete(member);
  return next;
}

/** What one agent row needs to draw and run its Update control. */
export interface ProviderUpdateControls {
  /** Present when the server reports a newer version for this instance. */
  readonly candidate: ProviderUpdateCandidate | undefined;
  /** True when Threadlines can run the update itself (otherwise: copy the command). */
  readonly oneClick: boolean;
  readonly isUpdating: boolean;
  readonly isResolvingBlockers: boolean;
  readonly runUpdate: (() => void) | undefined;
  /** Stops blocking processes and immediately runs the update when clear. */
  readonly resolveBlockers: (() => void) | undefined;
}

export interface ProviderUpdateRunner {
  readonly controlsFor: (liveProvider: ServerProvider | undefined) => ProviderUpdateControls;
}

export function useProviderUpdateRunner(
  providers: ReadonlyArray<ServerProvider>,
): ProviderUpdateRunner {
  const environmentId = useServerConfig()?.environment.environmentId ?? null;
  const storedRun = useProviderUpdateRunStore((state) => state.run);
  const resolvingBlockers = useProviderUpdateRunStore((state) => state.resolvingBlockers);
  // By update group: a driver's instances share one program and one update;
  // a community agent is its own.
  const [startingGroups, setStartingGroups] = useState<ReadonlySet<string>>(() => new Set());

  const candidateByInstanceId = useMemo(
    () =>
      new Map(
        collectProviderUpdateCandidates(providers).map((candidate) => [
          candidate.instanceId,
          candidate,
        ]),
      ),
    [providers],
  );

  const runUpdate = useCallback(async (candidate: ProviderUpdateCandidate) => {
    const group = providerUpdateGroupKey(candidate);
    let started = false;
    setStartingGroups((previous) => {
      if (previous.has(group)) return previous;
      started = true;
      return withMember(previous, group);
    });
    if (!started) return;
    // A community agent is updated to the listing the user was shown, named
    // by its digest; the server refuses if the registry has moved on.
    const recipeDigest = candidate.community?.updateCandidate?.recipeDigest;
    const tracking = trackProviderUpdates([group]);
    try {
      await ensureLocalApi().server.updateProvider({
        provider: candidate.driver,
        instanceId: candidate.instanceId,
        ...(recipeDigest ? { recipeDigest } : {}),
      });
    } catch (error) {
      // The run's notice reports it, as it would any other failed update.
      tracking.reportStartFailure(group, error);
    } finally {
      setStartingGroups((previous) => withoutMember(previous, group));
    }
  }, []);

  const resolveBlockers = useCallback((candidate: ProviderUpdateCandidate) => {
    void stopProviderUpdateBlockersAndUpdate(candidate, {
      onRemaining: (result) => {
        toastManager.add({
          type: "warning",
          title: "Claude is still running",
          description: result.message,
        });
      },
      onError: (error) => {
        toastManager.add(
          failureNotice({
            title: "Couldn't stop Claude processes",
            error,
          }),
        );
      },
    });
  }, []);

  const controlsFor = useCallback(
    (liveProvider: ServerProvider | undefined): ProviderUpdateControls => {
      const candidate = liveProvider
        ? candidateByInstanceId.get(liveProvider.instanceId)
        : undefined;
      if (!candidate) {
        return {
          candidate: undefined,
          oneClick: false,
          isUpdating: false,
          isResolvingBlockers: false,
          runUpdate: undefined,
          resolveBlockers: undefined,
        };
      }
      const oneClick = hasOneClickUpdateProviderCandidate(candidate, providers);
      const group = providerUpdateGroupKey(candidate);
      const isResolvingBlockers = isResolvingProviderUpdateBlockers(
        resolvingBlockers,
        environmentId,
        group,
      );
      const isUpdating =
        !isResolvingBlockers &&
        (startingGroups.has(group) ||
          isProviderUpdateRunMemberActive(storedRun, environmentId, group, providers) ||
          providers.some(
            (provider) =>
              providerUpdateGroupKey(provider) === group && isProviderUpdateActive(provider),
          ));
      return {
        candidate,
        oneClick,
        isUpdating,
        isResolvingBlockers,
        runUpdate: oneClick
          ? () => {
              if (
                isResolvingBlockers ||
                !canOneClickUpdateProviderCandidate(candidate, providers) ||
                startingGroups.has(group)
              ) {
                return;
              }
              void runUpdate(candidate);
            }
          : undefined,
        resolveBlockers: oneClick
          ? () => {
              if (isResolvingBlockers || isUpdating) return;
              resolveBlockers(candidate);
            }
          : undefined,
      };
    },
    [
      candidateByInstanceId,
      environmentId,
      providers,
      resolveBlockers,
      resolvingBlockers,
      runUpdate,
      startingGroups,
      storedRun,
    ],
  );

  return { controlsFor };
}
