/**
 * Recovery state and actions for a thread whose folder was deleted.
 *
 * Two surfaces have to offer the same way out — the notice above the composer
 * and the source control panel — and they must agree on whether the checkout is
 * missing, whether it can be recreated, and what happens when the user acts. So
 * the branch lookup, the two mutations, and the busy state live here once
 * instead of being rebuilt per surface.
 *
 * @module useCheckoutRecovery
 */
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";

import type { EnvironmentId, ProjectId, ThreadId } from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { readEnvironmentApi } from "../environmentApi";
import { useConnectedComputerCapability } from "../environments/computerCapabilities";
import {
  type CheckoutRecoveryState,
  type CheckoutStatusLike,
  selectCheckoutRecovery,
} from "../lib/checkoutRecovery";
import {
  gitBranchSearchInfiniteQueryOptions,
  gitCreateWorktreeMutationOptions,
  invalidateGitQueries,
  vcsListWorktreeSnapshotsQueryOptions,
  vcsRestoreWorktreeSnapshotMutationOptions,
} from "../lib/gitReactQuery";
import { newCommandId } from "../lib/utils";
import { failureNotice, toastManager } from "../components/ui/toast";

export interface CheckoutRecoveryView {
  /** Null when nothing is wrong with this thread's checkout. */
  readonly recovery: CheckoutRecoveryState | null;
  readonly isBusy: boolean;
  readonly onSwitchToProjectRoot: () => void;
  readonly onRecreateWorktree: () => void;
  readonly onRestoreSnapshot: () => void;
}

export function useCheckoutRecovery(input: {
  readonly environmentId: EnvironmentId | null;
  readonly projectId?: ProjectId | null | undefined;
  readonly threadId: ThreadId | null;
  /** Working directory the thread's surfaces operate in. */
  readonly cwd: string | null;
  readonly projectCwd: string | null;
  readonly branch: string | null;
  readonly status: CheckoutStatusLike | null | undefined;
}): CheckoutRecoveryView {
  const queryClient = useQueryClient();
  // A mutation, so a pull in the checkout being restored waits for it.
  const { mutateAsync: recreateWorktree } = useMutation(
    gitCreateWorktreeMutationOptions({ environmentId: input.environmentId }),
  );
  const { mutateAsync: restoreSnapshot } = useMutation(
    vcsRestoreWorktreeSnapshotMutationOptions({ environmentId: input.environmentId }),
  );
  const [isBusy, setIsBusy] = useState(false);
  const pathMissing =
    input.status?.pathMissing === true && input.status.storedWorktreeThreadId !== input.threadId;
  const branch = input.branch;
  const supportsSnapshots = useConnectedComputerCapability(
    input.environmentId,
    "worktreeRecoverySnapshots",
  );
  const supportsProjectSourceControlOverrides = useConnectedComputerCapability(
    input.environmentId,
    "sourceControlProjectOverrides",
  );
  const rpcProjectId =
    supportsProjectSourceControlOverrides && input.projectId ? input.projectId : undefined;

  // Only runs once a checkout is known to be missing, so the ordinary case
  // costs nothing. Recreating a worktree needs its branch to still exist;
  // offering the action without checking would hand the user a button that
  // fails.
  const branchQuery = useInfiniteQuery(
    gitBranchSearchInfiniteQueryOptions({
      environmentId: input.environmentId,
      cwd: input.projectCwd,
      query: branch ?? "",
      enabled: pathMissing && branch !== null && input.projectCwd !== null,
    }),
  );

  const snapshotsQuery = useQuery(
    vcsListWorktreeSnapshotsQueryOptions({
      environmentId: input.environmentId,
      cwd: input.projectCwd,
      enabled: pathMissing && supportsSnapshots && input.projectCwd !== null && input.cwd !== null,
    }),
  );

  const matchingSnapshot = useMemo(() => {
    if (!supportsSnapshots || !pathMissing || !input.cwd || !snapshotsQuery.data) {
      return null;
    }
    const found = snapshotsQuery.data.snapshots.find((snapshot) =>
      areFilesystemPathsEqual(snapshot.worktreePath, input.cwd!),
    );
    if (!found) {
      return null;
    }
    return {
      refName: found.refName,
      changedFileCount: found.changedFileCount,
      hasWorkingTreeChanges: found.hasWorkingTreeChanges,
      hasStagedChanges: found.hasStagedChanges,
      capturedAt: found.capturedAt,
    };
  }, [input.cwd, pathMissing, snapshotsQuery.data, supportsSnapshots]);

  const snapshotLookupPending =
    supportsSnapshots &&
    pathMissing &&
    input.projectCwd !== null &&
    input.cwd !== null &&
    snapshotsQuery.isPending;

  const branchExists = useMemo(() => {
    if (!pathMissing || branch === null) {
      return undefined;
    }
    if (branchQuery.isPending || branchQuery.data === undefined) {
      return undefined;
    }
    return branchQuery.data.pages.some((page) =>
      page.refs.some((ref) => !ref.isRemote && ref.name === branch),
    );
  }, [branch, branchQuery.data, branchQuery.isPending, pathMissing]);

  const recovery = useMemo(
    () =>
      selectCheckoutRecovery({
        threadId: input.threadId,
        cwd: input.cwd,
        projectCwd: input.projectCwd,
        branch,
        status: input.status,
        branchExists,
        matchingSnapshot,
        snapshotLookupPending,
      }),
    [
      branch,
      branchExists,
      input.threadId,
      input.cwd,
      input.projectCwd,
      input.status,
      matchingSnapshot,
      snapshotLookupPending,
    ],
  );

  const run = useCallback(
    async (
      action: (api: NonNullable<ReturnType<typeof readEnvironmentApi>>) => Promise<unknown>,
    ) => {
      const environmentId = input.environmentId;
      if (environmentId === null) {
        return;
      }
      const api = readEnvironmentApi(environmentId);
      if (!api) {
        return;
      }
      setIsBusy(true);
      try {
        await action(api);
        await invalidateGitQueries(queryClient, { environmentId });
      } catch (error) {
        toastManager.add(
          failureNotice({
            title: "Couldn't recover this thread's folder",
            error,
          }),
        );
      } finally {
        setIsBusy(false);
      }
    },
    [input.environmentId, queryClient],
  );

  const onSwitchToProjectRoot = useCallback(() => {
    const threadId = input.threadId;
    if (!threadId) {
      return;
    }
    // The same command the checkout picker dispatches: clearing the worktree
    // moves the thread to the project root, and the server cycles the session
    // into it on the next turn.
    void run((api) =>
      api.orchestration.dispatchCommand({
        type: "thread.checkout.select",
        commandId: newCommandId(),
        threadId,
        branch: null,
        worktreePath: null,
      }),
    );
  }, [input.threadId, run]);

  const onRecreateWorktree = useCallback(() => {
    if (!recovery?.projectCwd || !recovery.branch) {
      return;
    }
    const projectCwd = recovery.projectCwd;
    const refName = recovery.branch;
    const path = recovery.cwd;
    // Recreated at the same path on the same branch, so the thread resumes
    // exactly where it was rather than being moved somewhere new.
    void run(() =>
      recreateWorktree({
        cwd: projectCwd,
        ...(rpcProjectId ? { projectId: rpcProjectId } : {}),
        refName,
        path,
      }),
    );
  }, [recovery, recreateWorktree, rpcProjectId, run]);

  const onRestoreSnapshot = useCallback(() => {
    if (!supportsSnapshots || !recovery?.projectCwd || !recovery.matchingSnapshot) {
      return;
    }
    const projectCwd = recovery.projectCwd;
    const snapshotRef = recovery.matchingSnapshot.refName;
    const originalPath = recovery.cwd;
    const originalBranch = recovery.branch;
    const threadId = input.threadId;
    void run(async (api) => {
      const result = await restoreSnapshot({
        cwd: projectCwd,
        ...(rpcProjectId ? { projectId: rpcProjectId } : {}),
        refName: snapshotRef,
        path: originalPath,
      });
      // If the original branch moved or was detached, sync the thread to the
      // restored branch/path so it resumes cleanly.
      if (
        threadId &&
        (!areFilesystemPathsEqual(result.worktree.path, originalPath) ||
          result.worktree.refName !== originalBranch)
      ) {
        await api.orchestration.dispatchCommand({
          type: "thread.checkout.select",
          commandId: newCommandId(),
          threadId,
          branch: result.worktree.refName,
          worktreePath: result.worktree.path,
        });
      }
    });
  }, [input.threadId, recovery, restoreSnapshot, rpcProjectId, run, supportsSnapshots]);

  return { recovery, isBusy, onSwitchToProjectRoot, onRecreateWorktree, onRestoreSnapshot };
}
