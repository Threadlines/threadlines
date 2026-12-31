import { scopeProjectRef } from "@threadlines/client-runtime";
import type {
  EnvironmentId,
  ProjectId,
  VcsWorktreeSnapshot,
  VcsWorktreeStatus,
} from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import { cleanupProjectScript } from "@threadlines/shared/projectScripts";
import {
  findWorktreeBlockingThreads,
  type WorktreeUsageThread,
} from "@threadlines/shared/worktreeUsage";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FolderGit2Icon, RotateCcwIcon, Trash2Icon } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useComposerDraftStore } from "~/composerDraftStore";
import { readEnvironmentApi } from "~/environmentApi";
import { useConnectedComputerCapability } from "~/environments/computerCapabilities";
import { useArchivedThreadSnapshots } from "~/lib/archivedThreadsState";
import {
  gitQueryKeys,
  gitRemoveWorktreeMutationOptions,
  invalidateGitQueries,
  vcsDeleteWorktreeSnapshotMutationOptions,
  vcsListWorktreesQueryOptions,
  vcsListWorktreeSnapshotsQueryOptions,
  vcsRestoreWorktreeSnapshotMutationOptions,
} from "~/lib/gitReactQuery";
import { cn } from "~/lib/utils";
import { selectProjectByRef, selectThreadsForEnvironment, useStore } from "~/store";
import {
  classifyWorktreesForCleanup,
  describeWorktreeHolder,
  describeWorktreeRemovalError,
  formatWorktreePathForDisplay,
  isWorktreeBranchDeletable,
  isWorktreeSafeToDelete,
  isWorktreeSnapshotBlockError,
  summarizeWorktreeSelection,
  worktreeCleanupScriptFailure,
  type WorktreeCleanupRow,
} from "~/worktreeCleanup";
import { buildWorktreeDisplayLabels, describeWorktreeNotes } from "~/worktreeCleanupLabels";
import { RelativeTimeLabel } from "../RelativeTimeLabel";
import {
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { MenuItem } from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { failureNotice, stackedThreadToast, toastManager } from "../ui/toast";

/** The repository a cleanup reads and deletes in. */
export interface WorktreeCleanupTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  /** Any checkout of the repository; every one lists the same worktrees. */
  readonly cwd: string;
  /** The project root. Removals run here: git cannot remove the folder it stands in. */
  readonly projectCwd: string;
}

function collectDraftWorktreeThreads(
  draftThreadsByThreadKey: ReturnType<
    typeof useComposerDraftStore.getState
  >["draftThreadsByThreadKey"],
  environmentId: EnvironmentId,
): readonly WorktreeUsageThread[] {
  const result: WorktreeUsageThread[] = [];
  for (const [draftKey, draft] of Object.entries(draftThreadsByThreadKey)) {
    if (draft.environmentId !== environmentId || draft.promotedTo || draft.worktreePath === null) {
      continue;
    }
    result.push({
      id: `draft:${draftKey}`,
      title: draft.branch ? `Draft (${draft.branch})` : "Draft thread",
      worktreePath: draft.worktreePath,
      effectiveCwd: null,
      session: null,
    });
  }
  return result;
}

function findCurrentBlockingThreadTitles(
  environmentId: EnvironmentId,
  worktreePath: string,
): readonly string[] {
  const liveThreads = selectThreadsForEnvironment(useStore.getState(), environmentId);
  const draftThreads = collectDraftWorktreeThreads(
    useComposerDraftStore.getState().draftThreadsByThreadKey,
    environmentId,
  );
  return findWorktreeBlockingThreads({
    worktreePath,
    threads: [...liveThreads, ...draftThreads],
  }).map((thread) => thread.title ?? "Untitled thread");
}

/**
 * The cleanup rows for one repository, classified against the active, draft,
 * and archived threads of its environment. `worktrees` is undefined until the
 * list has loaded.
 */
function useWorktreeCleanupRows(
  environmentId: EnvironmentId,
  worktrees: readonly VcsWorktreeStatus[] | undefined,
) {
  const environmentIds = useMemo(() => [environmentId], [environmentId]);
  const archived = useArchivedThreadSnapshots(environmentIds);
  const liveThreads = useStore(
    useShallow((state) => selectThreadsForEnvironment(state, environmentId)),
  );
  const draftThreadsByThreadKey = useComposerDraftStore((state) => state.draftThreadsByThreadKey);
  const activeThreads = useMemo<readonly WorktreeUsageThread[]>(
    () => [...liveThreads, ...collectDraftWorktreeThreads(draftThreadsByThreadKey, environmentId)],
    [draftThreadsByThreadKey, environmentId, liveThreads],
  );
  const hasArchivedSnapshot = useMemo(
    () => archived.snapshots.some((entry) => entry.environmentId === environmentId),
    [archived.snapshots, environmentId],
  );
  const archivedThreads = useMemo(
    () => archived.snapshots.flatMap((entry) => entry.snapshot.threads),
    [archived.snapshots],
  );
  // Any failed or disconnected read leaves archived threads unknown, even with
  // no thrown error, so an archived worktree never reads as unused.
  const archivedThreadsUnknown =
    archived.error !== null || (!archived.isLoading && !hasArchivedSnapshot);
  // A server with worktree pickup says which worktrees Threadlines made.
  const managedKnown = useConnectedComputerCapability(environmentId, "worktreePickup");
  const rows = useMemo(
    () =>
      classifyWorktreesForCleanup({
        worktrees: worktrees ?? [],
        liveThreads: activeThreads,
        archivedThreads,
        archivedThreadsUnknown,
        managedKnown,
      }),
    [activeThreads, archivedThreads, archivedThreadsUnknown, managedKnown, worktrees],
  );
  return {
    rows,
    // The archived list decides which rows read as "archived", so rows shown
    // before it lands would pre-check a worktree an archived thread wants.
    archiveLoading: archived.isLoading && !hasArchivedSnapshot && archived.error === null,
    /** A read is in flight, even with an older list in hand. */
    archiveRefreshing: archived.isLoading,
  };
}

function describeSnapshotMeta(snapshot: VcsWorktreeSnapshot): string {
  const parts: string[] = [];
  if (snapshot.changedFileCount > 0) {
    parts.push(
      `${snapshot.changedFileCount} changed file${snapshot.changedFileCount === 1 ? "" : "s"}`,
    );
  } else if (snapshot.branch === null) {
    parts.push("detached HEAD commit");
  } else {
    parts.push("saved state");
  }
  const timestamp = Date.parse(snapshot.capturedAt);
  if (Number.isFinite(timestamp)) {
    const formatted = new Intl.DateTimeFormat(undefined, {
      month: "short",
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(new Date(timestamp));
    parts.push(formatted);
  }
  return parts.join(" · ");
}

/**
 * The branch menu's entry point into worktree cleanup.
 *
 * Mounted only while the branch menu is open. Its count is a hint drawn from
 * whatever list is at hand; the dialog reads a fresh one, so a stale count
 * never turns into a stale deletion.
 */
export function BranchMenuCleanupItem({
  target,
  disabledReason,
  onOpen,
}: {
  readonly target: WorktreeCleanupTarget;
  readonly disabledReason?: string | null | undefined;
  readonly onOpen: () => void;
}) {
  const enabled = disabledReason == null;
  const supportsSnapshots = useConnectedComputerCapability(
    target.environmentId,
    "worktreeRecoverySnapshots",
  );
  const worktreesQuery = useQuery(
    vcsListWorktreesQueryOptions({
      environmentId: target.environmentId,
      cwd: target.projectCwd,
      enabled,
    }),
  );
  const snapshotsQuery = useQuery(
    vcsListWorktreeSnapshotsQueryOptions({
      environmentId: target.environmentId,
      cwd: target.projectCwd,
      enabled: enabled && supportsSnapshots,
    }),
  );
  const { rows, archiveLoading } = useWorktreeCleanupRows(
    target.environmentId,
    enabled ? worktreesQuery.data?.worktrees : undefined,
  );
  const unusedCount = rows.filter((row) => row.state === "unused").length;
  const archivedCount = rows.filter((row) => row.state === "archived").length;
  const snapshotCount =
    enabled && supportsSnapshots ? (snapshotsQuery.data?.snapshots.length ?? 0) : 0;
  const isCounting =
    enabled &&
    (worktreesQuery.isPending || archiveLoading || (supportsSnapshots && snapshotsQuery.isPending));
  // Stay reachable when saved recovery snapshots exist even after the last
  // linked worktree is removed.
  const snapshotsSettledEmpty =
    !supportsSnapshots ||
    (snapshotsQuery.isSuccess && !snapshotsQuery.isFetching && snapshotCount === 0);
  const nothingToClean =
    enabled &&
    worktreesQuery.isSuccess &&
    !worktreesQuery.isFetching &&
    rows.length === 0 &&
    snapshotsSettledEmpty;

  const badgeParts: string[] = [];
  if (unusedCount > 0) {
    badgeParts.push(`${unusedCount} unused`);
  } else if (archivedCount > 0) {
    badgeParts.push(`${archivedCount} archived`);
  }
  if (snapshotCount > 0) {
    badgeParts.push(`${snapshotCount} saved`);
  }

  return (
    <MenuItem disabled={!enabled || nothingToClean} onClick={onOpen}>
      <FolderGit2Icon className="size-3.5" />
      <span>Clean up worktrees...</span>
      {isCounting ? (
        <Spinner className="ms-auto size-3 shrink-0 text-muted-foreground motion-reduce:animate-none" />
      ) : enabled && badgeParts.length > 0 ? (
        <span className="ms-auto shrink-0 text-[10px] text-muted-foreground tabular-nums">
          {badgeParts.join(" · ")}
        </span>
      ) : null}
    </MenuItem>
  );
}

/** Checks a removal leaves out because the user chose to delete past them. */
interface RemovalOverrides {
  readonly saveSnapshot?: false;
  readonly skipCleanupScript?: true;
}

type WorktreeCleanupProgress =
  | { readonly status: "deleting" }
  | { readonly status: "deleted" }
  | {
      readonly status: "failed";
      readonly message: string;
      /** The end of the cleanup script's output, when that is what failed. */
      readonly output?: string | null;
      /** What the user can choose to leave out, and what earlier tries left out already. */
      readonly blockedBy: "snapshot" | "cleanup-script" | null;
      readonly overrides: RemovalOverrides;
    };

type BusySnapshotState = {
  readonly refName: string;
  readonly action: "restore" | "discard";
};

type BatchProgressState = {
  readonly completed: number;
  readonly total: number;
  readonly stopping: boolean;
};

/**
 * Batch cleanup for a project's spare checkouts.
 *
 * Opens on a fresh list rather than whatever the menu last saw, so it never
 * offers a folder that was deleted moments ago. Until a run starts, the rows
 * follow the live thread list; the run freezes them so each keeps its
 * outcome. Deletions run one at a time and report in place, and failed or
 * remaining rows can be handled without reopening. Mounted fresh per open,
 * which resets selection and progress.
 */
export function WorktreeCleanupDialogBody({
  target,
  projectName,
  defaultBranchName,
  onDone,
  onBusyChange,
  onSwitchCheckout,
}: {
  readonly target: WorktreeCleanupTarget;
  readonly projectName: string;
  readonly defaultBranchName: string | null;
  readonly onDone: () => void;
  /** Signals whether a deletion or snapshot operation is currently in flight. */
  readonly onBusyChange?: ((busy: boolean) => void) | undefined;
  /** Omitted when no thread is open: there is nothing to move. */
  readonly onSwitchCheckout?: ((row: WorktreeCleanupRow) => void) | undefined;
}) {
  const queryClient = useQueryClient();
  const supportsSnapshots = useConnectedComputerCapability(
    target.environmentId,
    "worktreeRecoverySnapshots",
  );
  const supportsProjectSourceControlOverrides = useConnectedComputerCapability(
    target.environmentId,
    "sourceControlProjectOverrides",
  );
  const supportsDeleteBranchOnRemove = useConnectedComputerCapability(
    target.environmentId,
    "worktreeRemoveDeleteBranch",
  );
  const runsCleanupScripts = useConnectedComputerCapability(target.environmentId, "worktreePorts");
  const projectScripts = useStore((state) =>
    target.projectId == null
      ? undefined
      : selectProjectByRef(state, scopeProjectRef(target.environmentId, target.projectId))?.scripts,
  );
  const cleanupScript =
    runsCleanupScripts && projectScripts !== undefined
      ? cleanupProjectScript(projectScripts)
      : null;
  // A mutation per worktree, so a pull in one being removed waits for it.
  const { mutateAsync: removeWorktree } = useMutation(
    gitRemoveWorktreeMutationOptions({ environmentId: target.environmentId }),
  );
  const { mutateAsync: restoreSnapshot } = useMutation(
    vcsRestoreWorktreeSnapshotMutationOptions({ environmentId: target.environmentId }),
  );
  const { mutateAsync: deleteSnapshot } = useMutation(
    vcsDeleteWorktreeSnapshotMutationOptions({ environmentId: target.environmentId }),
  );
  const worktreesQuery = useQuery({
    ...vcsListWorktreesQueryOptions({
      environmentId: target.environmentId,
      cwd: target.projectCwd,
    }),
    refetchOnMount: "always",
  });
  const snapshotsQuery = useQuery({
    ...vcsListWorktreeSnapshotsQueryOptions({
      environmentId: target.environmentId,
      cwd: target.projectCwd,
      enabled: supportsSnapshots,
    }),
    refetchOnMount: "always",
  });
  const snapshots = supportsSnapshots ? (snapshotsQuery.data?.snapshots ?? []) : [];
  const snapshotsLoading =
    supportsSnapshots && !snapshotsQuery.isFetchedAfterMount && !snapshotsQuery.isError;
  const snapshotsError =
    supportsSnapshots && snapshotsQuery.isFetchedAfterMount && snapshotsQuery.isError
      ? snapshotsQuery.error
      : null;

  const [busySnapshot, setBusySnapshot] = useState<BusySnapshotState | null>(null);
  const [confirmDiscardRef, setConfirmDiscardRef] = useState<string | null>(null);
  const [confirmNoSnapshotPath, setConfirmNoSnapshotPath] = useState<string | null>(null);
  const [deleteShippedBranches, setDeleteShippedBranches] = useState(false);
  const [batchState, setBatchState] = useState<BatchProgressState | null>(null);
  const stopRequestedRef = useRef(false);

  const freshWorktrees =
    worktreesQuery.isFetchedAfterMount && worktreesQuery.isSuccess
      ? worktreesQuery.data.worktrees
      : undefined;
  const live = useWorktreeCleanupRows(target.environmentId, freshWorktrees);
  const [runRows, setRunRows] = useState<readonly WorktreeCleanupRow[] | null>(null);
  const rows = runRows ?? live.rows;
  const listError =
    runRows === null && worktreesQuery.isFetchedAfterMount && worktreesQuery.isError
      ? worktreesQuery.error
      : null;
  // Deletions act on what the dialog shows, so wait for all fresh reads.
  const isLoading =
    runRows === null &&
    listError === null &&
    (freshWorktrees === undefined || live.archiveRefreshing || snapshotsLoading);

  const cleanableRows = useMemo(() => rows.filter((row) => row.state !== "in-use"), [rows]);
  const inUseRows = useMemo(() => rows.filter((row) => row.state === "in-use"), [rows]);
  const worktreeLabels = useMemo(
    () => buildWorktreeDisplayLabels(rows.map((row) => row.path)),
    [rows],
  );
  const snapshotLabels = useMemo(
    () => buildWorktreeDisplayLabels(snapshots.map((snapshot) => snapshot.worktreePath)),
    [snapshots],
  );

  // Null until the user changes a tick or restores a snapshot, so the safe rows
  // stay ticked while the list settles. A row that goes into use drops out either way.
  const [pickedPaths, setPickedPaths] = useState<ReadonlySet<string> | null>(null);
  const selectedPaths = useMemo(() => {
    const picked =
      pickedPaths ?? new Set(cleanableRows.filter(isWorktreeSafeToDelete).map((row) => row.path));
    return new Set(cleanableRows.filter((row) => picked.has(row.path)).map((row) => row.path));
  }, [cleanableRows, pickedPaths]);
  const [progress, setProgress] = useState<ReadonlyMap<string, WorktreeCleanupProgress>>(
    () => new Map(),
  );
  const [isRunning, setIsRunning] = useState(false);
  const hasRun = runRows !== null && !isRunning;
  const locked = runRows !== null;
  const isSnapshotBusyAny = busySnapshot !== null;
  const isBusy = isRunning || isSnapshotBusyAny;
  useEffect(() => {
    onBusyChange?.(isBusy);
    return () => {
      onBusyChange?.(false);
    };
  }, [isBusy, onBusyChange]);

  const selection = summarizeWorktreeSelection(cleanableRows, selectedPaths);
  const allSelected = cleanableRows.length > 0 && selection.count === cleanableRows.length;
  const showSelectAll = !locked && !isLoading && listError === null && cleanableRows.length > 1;
  const failedRows = hasRun
    ? cleanableRows.filter((row) => progress.get(row.path)?.status === "failed")
    : [];
  const remainingCleanableCount = hasRun
    ? cleanableRows.filter((row) => !progress.has(row.path)).length
    : 0;

  const toggleRow = (path: string, checked: boolean) => {
    const next = new Set(selectedPaths);
    if (checked) {
      next.add(path);
    } else {
      next.delete(path);
    }
    setPickedPaths(next);
  };

  const selectedRows = useMemo(
    () => cleanableRows.filter((row) => selectedPaths.has(row.path)),
    [cleanableRows, selectedPaths],
  );
  const deletableBranchRows = useMemo(
    () => cleanableRows.filter((row) => isWorktreeBranchDeletable(row, defaultBranchName)),
    [cleanableRows, defaultBranchName],
  );
  const selectedDeletableBranchCount = useMemo(
    () => selectedRows.filter((row) => isWorktreeBranchDeletable(row, defaultBranchName)).length,
    [defaultBranchName, selectedRows],
  );
  const showDeleteBranchesToggle =
    !locked &&
    !isLoading &&
    listError === null &&
    supportsDeleteBranchOnRemove &&
    deletableBranchRows.length > 0;
  const willCaptureRecoverySnapshot =
    supportsSnapshots && selectedRows.some((row) => row.dirty || row.refName === null);

  const handleContinueCleaning = () => {
    const deletedPaths = [...progress.entries()]
      .filter(([, entry]) => entry.status === "deleted")
      .map(([path]) => path);
    const previousSelection = new Set(selectedPaths);
    setRunRows(null);
    setProgress(new Map());
    setConfirmNoSnapshotPath(null);
    setPickedPaths((current) => {
      const base = current ?? previousSelection;
      return new Set(
        [...base].filter(
          (path) => !deletedPaths.some((excluded) => areFilesystemPathsEqual(path, excluded)),
        ),
      );
    });
  };

  const handleRestoreSnapshot = async (snapshot: VcsWorktreeSnapshot) => {
    if (busySnapshot !== null || isRunning) {
      return;
    }
    const deletedPaths = [...progress.entries()]
      .filter(([, entry]) => entry.status === "deleted")
      .map(([path]) => path);
    const previousSelection = new Set(selectedPaths);
    onBusyChange?.(true);
    setConfirmDiscardRef(null);
    setConfirmNoSnapshotPath(null);
    setBusySnapshot({ refName: snapshot.refName, action: "restore" });
    try {
      const restored = await restoreSnapshot({
        cwd: target.projectCwd,
        ...(supportsProjectSourceControlOverrides && target.projectId
          ? { projectId: target.projectId }
          : {}),
        refName: snapshot.refName,
      });
      await invalidateGitQueries(queryClient, { environmentId: target.environmentId });
      const pathsToUnpick = [restored.worktree.path, ...deletedPaths];
      setRunRows(null);
      setProgress(new Map());
      // Drop paths deleted in the finished run and the newly restored path from
      // selection (converting null to an explicit set) so a clean restored
      // worktree never comes back pre-checked while keeping excluded rows off.
      setPickedPaths((current) => {
        const base = current ?? previousSelection;
        return new Set(
          [...base].filter(
            (path) => !pathsToUnpick.some((excluded) => areFilesystemPathsEqual(path, excluded)),
          ),
        );
      });
      const detailParts = [
        `Restored ${restored.worktree.refName} at ${formatWorktreePathForDisplay(restored.worktree.path)}.`,
      ];
      if (!restored.snapshotDeleted) {
        detailParts.push("The saved snapshot ref could not be removed automatically.");
      }
      if (restored.warnings && restored.warnings.length > 0) {
        detailParts.push(restored.warnings.join(" "));
      }
      const hasNotices =
        !restored.snapshotDeleted || Boolean(restored.warnings && restored.warnings.length > 0);
      toastManager.add(
        stackedThreadToast({
          type: hasNotices ? "warning" : "success",
          title: "Restored worktree snapshot",
          description: detailParts.join(" "),
        }),
      );
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't restore worktree snapshot",
          error,
        }),
      );
    } finally {
      setBusySnapshot(null);
      onBusyChange?.(false);
    }
  };

  const handleDiscardSnapshot = async (snapshot: VcsWorktreeSnapshot) => {
    if (busySnapshot !== null || isRunning) {
      return;
    }
    onBusyChange?.(true);
    setConfirmDiscardRef(null);
    setConfirmNoSnapshotPath(null);
    setBusySnapshot({ refName: snapshot.refName, action: "discard" });
    try {
      await deleteSnapshot({
        cwd: target.projectCwd,
        refName: snapshot.refName,
      });
      await queryClient.invalidateQueries({
        queryKey: gitQueryKeys.worktreeSnapshots(target.environmentId, target.projectCwd),
      });
    } catch (error) {
      toastManager.add(
        failureNotice({
          title: "Couldn't discard recovery snapshot",
          error,
        }),
      );
    } finally {
      setBusySnapshot(null);
      onBusyChange?.(false);
    }
  };

  const removeRows = async (
    targets: readonly WorktreeCleanupRow[],
    overrides: RemovalOverrides = {},
  ) => {
    if (isRunning || busySnapshot !== null || targets.length === 0) {
      return;
    }
    onBusyChange?.(true);
    stopRequestedRef.current = false;
    setConfirmDiscardRef(null);
    setConfirmNoSnapshotPath(null);
    setRunRows((current) => current ?? rows);
    setIsRunning(true);
    setBatchState({ completed: 0, total: targets.length, stopping: false });
    try {
      let completed = 0;
      for (const row of targets) {
        if (stopRequestedRef.current) {
          break;
        }
        setProgress((current) => new Map(current).set(row.path, { status: "deleting" }));
        try {
          if (readEnvironmentApi(target.environmentId) === undefined) {
            throw new Error("Not connected to this computer right now.");
          }
          // Recheck live and unpromoted draft thread ownership right before
          // deleting so a thread that claimed this folder mid-batch is never disrupted.
          const blockingTitles = findCurrentBlockingThreadTitles(target.environmentId, row.path);
          if (blockingTitles.length > 0) {
            const quoted = blockingTitles.map((title) => `"${title}"`).join(", ");
            throw new Error(`Now in use by ${quoted}.`);
          }
          const shouldDeleteBranch =
            deleteShippedBranches &&
            supportsDeleteBranchOnRemove &&
            row.refName !== null &&
            isWorktreeBranchDeletable(row, defaultBranchName);
          await removeWorktree({
            cwd: target.projectCwd,
            path: row.path,
            force: true,
            // The row showed its lock and the user ticked it anyway.
            ...(row.lockReason !== null ? { unlock: true } : {}),
            ...overrides,
            ...(shouldDeleteBranch && row.refName !== null
              ? { deleteBranchName: row.refName }
              : {}),
          });
          setProgress((current) => new Map(current).set(row.path, { status: "deleted" }));
        } catch (error) {
          const scriptFailure = worktreeCleanupScriptFailure(error);
          setProgress((current) =>
            new Map(current).set(row.path, {
              status: "failed",
              message: describeWorktreeRemovalError(error),
              output: scriptFailure?.outputTail ?? null,
              blockedBy:
                scriptFailure !== null
                  ? "cleanup-script"
                  : overrides.saveSnapshot !== false && isWorktreeSnapshotBlockError(error)
                    ? "snapshot"
                    : null,
              overrides,
            }),
          );
        }
        completed += 1;
        setBatchState((current) => (current === null ? null : { ...current, completed }));
      }
      await invalidateGitQueries(queryClient, { environmentId: target.environmentId });
    } finally {
      stopRequestedRef.current = false;
      setBatchState(null);
      setIsRunning(false);
      onBusyChange?.(false);
    }
  };

  const requestStopBatch = () => {
    stopRequestedRef.current = true;
    setBatchState((current) => (current === null ? null : { ...current, stopping: true }));
  };

  const safeCount = cleanableRows.filter(isWorktreeSafeToDelete).length;
  // The count on the menu row promises N unused; explain here why fewer
  // start checked: only the rows whose removal provably loses nothing.
  const preselectionNote =
    cleanableRows.length === 0
      ? ""
      : safeCount === 0
        ? " Each one has something to check first, so none are ticked yet."
        : safeCount < cleanableRows.length
          ? ` The ${safeCount} with nothing to lose ${safeCount === 1 ? "is" : "are"} already ticked; the rest say what deleting them would lose.`
          : "";
  const deletedCount = [...progress.values()].filter((entry) => entry.status === "deleted").length;
  const summary =
    isRunning && batchState !== null
      ? batchState.stopping
        ? "Stopping after the current worktree..."
        : batchState.total === 1
          ? "Deleting worktree..."
          : `Deleting ${Math.min(batchState.completed + 1, batchState.total)} of ${batchState.total} worktrees...`
      : hasRun
        ? `Deleted ${deletedCount} worktree${deletedCount === 1 ? "" : "s"}.${
            failedRows.length > 0
              ? ` ${failedRows.length} couldn't be deleted; the reason is under ${failedRows.length === 1 ? "it" : "each"}.`
              : ""
          }`
        : isLoading
          ? "Checking which worktrees are safe to delete..."
          : listError !== null
            ? "Couldn't read this project's worktrees."
            : cleanableRows.length === 0
              ? inUseRows.length === 0
                ? snapshots.length > 0
                  ? `${projectName} has no other worktrees. ${snapshots.length} recovery snapshot${snapshots.length === 1 ? "" : "s"} can still be restored.`
                  : `${projectName} has no other worktrees.`
                : "Every worktree is in use."
              : `${projectName} has ${cleanableRows.length} worktree${
                  cleanableRows.length === 1 ? "" : "s"
                } no active thread is using.${preselectionNote}`;

  const showSnapshotsSection =
    !isLoading && supportsSnapshots && (snapshots.length > 0 || snapshotsError !== null);
  const showWorktreesSection = !isLoading && listError === null && rows.length > 0;
  const isCloseOnlyFooter =
    !isRunning && !hasRun && listError === null && !isLoading && cleanableRows.length === 0;

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>Clean up worktrees</AlertDialogTitle>
        <AlertDialogDescription className="flex items-center gap-2">
          {isLoading || isRunning ? (
            <Spinner className="size-3.5 shrink-0 motion-reduce:animate-none" />
          ) : null}
          <span>{summary}</span>
        </AlertDialogDescription>
      </AlertDialogHeader>
      {listError !== null ? (
        <p className="-mt-2 px-6 text-muted-foreground text-xs">{listError.message}</p>
      ) : null}
      {showSelectAll ? (
        <div className="-mt-2 flex justify-end px-6 pb-1">
          <Button
            disabled={isSnapshotBusyAny}
            onClick={() =>
              setPickedPaths(
                allSelected ? new Set() : new Set(cleanableRows.map((row) => row.path)),
              )
            }
            size="xs"
            variant="ghost"
          >
            {allSelected ? "Select none" : `Select all ${cleanableRows.length}`}
          </Button>
        </div>
      ) : null}
      {/* Sides match the header's p-6; the popup itself is unpadded. */}
      <div className={cn("max-h-72 overflow-y-auto px-6", !showSelectAll && "-mt-2")}>
        {showWorktreesSection ? (
          <div>
            {cleanableRows.map((row) => {
              const notes = describeWorktreeNotes(row, defaultBranchName);
              const rowProgress = progress.get(row.path);
              const rowLabel =
                worktreeLabels.get(row.path) ?? formatWorktreePathForDisplay(row.path);
              const isConfirmingNoSnapshot = confirmNoSnapshotPath === row.path;
              return (
                <div
                  className="flex items-start gap-2.5 border-border/55 border-b py-2 last:border-b-0"
                  key={row.path}
                  title={row.path}
                >
                  {/* The label stops short of the switch button so clicking that
                      button never doubles as a tick. */}
                  <div className="flex min-w-0 flex-1 flex-col">
                    <label className="flex min-w-0 flex-1 items-start gap-2.5">
                      <Checkbox
                        checked={selectedPaths.has(row.path)}
                        className="mt-0.5"
                        disabled={locked || isSnapshotBusyAny}
                        onCheckedChange={(checked) => toggleRow(row.path, checked === true)}
                      />
                      <span className="flex min-w-0 flex-1 flex-col">
                        <span className="flex min-w-0 items-baseline gap-2">
                          <span className="truncate text-sm">{rowLabel}</span>
                          {row.refName ? (
                            <span className="truncate text-muted-foreground text-xs">
                              {row.refName}
                            </span>
                          ) : null}
                          {row.lastCommitAt ? (
                            <span className="ms-auto shrink-0 text-[11px] text-muted-foreground tabular-nums">
                              <RelativeTimeLabel at={row.lastCommitAt} />
                            </span>
                          ) : null}
                        </span>
                        {notes.length > 0 ? (
                          <span className="text-muted-foreground text-xs">{notes.join(", ")}</span>
                        ) : null}
                        {rowProgress?.status === "failed" ? (
                          <span className="text-destructive-foreground text-xs">
                            {rowProgress.message}
                          </span>
                        ) : null}
                      </span>
                    </label>
                    {rowProgress?.status === "failed" && rowProgress.output ? (
                      <pre className="ms-6 mt-1.5 max-h-28 overflow-auto rounded-md bg-muted/50 px-2 py-1.5 font-mono text-[11px] leading-relaxed break-words whitespace-pre-wrap">
                        {rowProgress.output}
                      </pre>
                    ) : null}
                    {rowProgress?.status === "failed" &&
                    rowProgress.blockedBy === "cleanup-script" &&
                    !isRunning ? (
                      <div className="mt-1.5 ps-6">
                        <Button
                          aria-label={`Delete ${rowLabel} without running its cleanup script`}
                          disabled={isSnapshotBusyAny}
                          onClick={() => {
                            void removeRows([row], {
                              ...rowProgress.overrides,
                              skipCleanupScript: true,
                            });
                          }}
                          size="xs"
                          variant="destructive-outline"
                        >
                          Delete anyway
                        </Button>
                      </div>
                    ) : null}
                    {rowProgress?.status === "failed" &&
                    rowProgress.blockedBy === "snapshot" &&
                    !isRunning ? (
                      <div className="mt-1.5 flex items-center gap-1.5 ps-6">
                        {isConfirmingNoSnapshot ? (
                          <>
                            <Button
                              disabled={isSnapshotBusyAny}
                              onClick={() => setConfirmNoSnapshotPath(null)}
                              size="xs"
                              variant="ghost"
                            >
                              Cancel
                            </Button>
                            <Button
                              aria-label={`Confirm delete ${rowLabel} without snapshot`}
                              disabled={isSnapshotBusyAny}
                              onClick={() => {
                                void removeRows([row], {
                                  ...rowProgress.overrides,
                                  saveSnapshot: false,
                                });
                              }}
                              size="xs"
                              variant="destructive"
                            >
                              Discard &amp; delete
                            </Button>
                          </>
                        ) : (
                          <Button
                            disabled={isSnapshotBusyAny}
                            onClick={() => setConfirmNoSnapshotPath(row.path)}
                            size="xs"
                            variant="destructive-outline"
                          >
                            Delete without snapshot
                          </Button>
                        )}
                      </div>
                    ) : null}
                  </div>
                  {rowProgress ? (
                    <span className="mt-1 shrink-0 text-[10px] text-muted-foreground">
                      {rowProgress.status === "deleting"
                        ? "deleting"
                        : rowProgress.status === "deleted"
                          ? "deleted"
                          : "failed"}
                    </span>
                  ) : null}
                  {onSwitchCheckout &&
                  row.refName &&
                  !row.missing &&
                  !row.prunable &&
                  rowProgress?.status !== "deleted" ? (
                    <Button
                      aria-label={`Switch checkout to ${rowLabel}`}
                      className="shrink-0"
                      disabled={locked || isSnapshotBusyAny}
                      onClick={() => onSwitchCheckout(row)}
                      size="icon-xs"
                      tooltip="Switch checkout here"
                      variant="ghost"
                    >
                      <FolderGit2Icon />
                    </Button>
                  ) : null}
                </div>
              );
            })}
            {inUseRows.map((row) => {
              const rowLabel =
                worktreeLabels.get(row.path) ?? formatWorktreePathForDisplay(row.path);
              return (
                <div
                  className="flex items-baseline gap-2 border-border/55 border-b py-2 opacity-64 last:border-b-0"
                  key={row.path}
                  title={row.path}
                >
                  <span className="truncate text-sm">{rowLabel}</span>
                  {row.refName ? (
                    <span className="truncate text-muted-foreground text-xs">{row.refName}</span>
                  ) : null}
                  <span
                    className="ms-auto max-w-[50%] shrink-0 truncate text-[10px] text-muted-foreground"
                    title={row.blockingThreadTitles.join("\n")}
                  >
                    {describeWorktreeHolder(row)}
                  </span>
                </div>
              );
            })}
          </div>
        ) : null}
        {showSnapshotsSection ? (
          <div className={cn(showWorktreesSection && "mt-2 border-border border-t pt-3")}>
            <div className="mb-1.5 flex items-center justify-between gap-2">
              <span className="text-xs font-medium text-foreground">Saved recovery snapshots</span>
              {snapshotsError === null ? (
                <span className="text-[11px] text-muted-foreground tabular-nums">
                  {snapshots.length}
                </span>
              ) : null}
            </div>
            {snapshotsError !== null ? (
              <div className="flex items-center justify-between gap-2 py-1.5 text-xs text-muted-foreground">
                <span>Couldn't load recovery snapshots.</span>
                <Button
                  disabled={isBusy}
                  onClick={() => {
                    void snapshotsQuery.refetch();
                  }}
                  size="xs"
                  variant="outline"
                >
                  Retry
                </Button>
              </div>
            ) : (
              snapshots.map((snapshot) => {
                const isRestoring =
                  busySnapshot?.refName === snapshot.refName && busySnapshot.action === "restore";
                const isDiscarding =
                  busySnapshot?.refName === snapshot.refName && busySnapshot.action === "discard";
                const isConfirmingDiscard = confirmDiscardRef === snapshot.refName;
                const snapshotLabel =
                  snapshotLabels.get(snapshot.worktreePath) ??
                  formatWorktreePathForDisplay(snapshot.worktreePath);
                return (
                  <div
                    className="flex items-center gap-2 border-border/55 border-b py-2 last:border-b-0"
                    key={snapshot.refName}
                    title={snapshot.worktreePath}
                  >
                    <div className="flex min-w-0 flex-1 flex-col">
                      <div className="flex min-w-0 items-baseline gap-2">
                        <span className="truncate text-sm text-foreground">{snapshotLabel}</span>
                        <span className="truncate text-xs text-muted-foreground">
                          {snapshot.branch ?? "Detached HEAD"}
                        </span>
                      </div>
                      <span className="text-xs text-muted-foreground">
                        {describeSnapshotMeta(snapshot)}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      {isDiscarding ? (
                        <span className="px-1.5 text-xs text-muted-foreground">Discarding...</span>
                      ) : isConfirmingDiscard ? (
                        <>
                          <Button
                            size="xs"
                            variant="ghost"
                            disabled={isBusy}
                            onClick={() => setConfirmDiscardRef(null)}
                          >
                            Cancel
                          </Button>
                          <Button
                            aria-label={`Confirm discard snapshot for ${snapshotLabel}`}
                            size="xs"
                            variant="destructive"
                            disabled={isBusy}
                            onClick={() => {
                              void handleDiscardSnapshot(snapshot);
                            }}
                          >
                            Discard
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button
                            size="xs"
                            variant="outline"
                            disabled={isBusy}
                            onClick={() => {
                              void handleRestoreSnapshot(snapshot);
                            }}
                          >
                            <RotateCcwIcon className="size-3" />
                            {isRestoring ? "Restoring..." : "Restore"}
                          </Button>
                          <Button
                            aria-label={`Discard snapshot for ${snapshotLabel}`}
                            size="icon-xs"
                            variant="ghost"
                            tooltip="Discard snapshot"
                            disabled={isBusy}
                            onClick={() => setConfirmDiscardRef(snapshot.refName)}
                          >
                            <Trash2Icon className="size-3.5" />
                          </Button>
                        </>
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        ) : null}
      </div>
      {showDeleteBranchesToggle ? (
        <label className="mt-3 flex select-none items-center gap-2.5 px-6 text-xs text-muted-foreground">
          <Checkbox
            checked={deleteShippedBranches}
            disabled={isSnapshotBusyAny}
            onCheckedChange={(checked) => setDeleteShippedBranches(checked === true)}
          />
          <span>
            Also delete shipped local branches
            {selectedDeletableBranchCount > 0 ? ` (${selectedDeletableBranchCount})` : ""}
          </span>
        </label>
      ) : null}
      {!hasRun && !isRunning && cleanupScript !== null && selectedRows.length > 0 ? (
        <p className="mt-2 px-6 text-xs text-muted-foreground">
          The cleanup script "{cleanupScript.name}" runs in each worktree before it is deleted.
        </p>
      ) : null}
      {!hasRun && !isRunning && !isLoading && listError === null && willCaptureRecoverySnapshot ? (
        <p className="mt-2 px-6 text-xs text-muted-foreground">
          Worktrees with uncommitted changes or detached commits save a recovery snapshot before
          deletion.
        </p>
      ) : null}
      <AlertDialogFooter className="mt-4">
        {isRunning ? (
          <>
            {batchState !== null && batchState.total > 1 ? (
              <Button
                disabled={batchState.stopping}
                onClick={requestStopBatch}
                size="sm"
                variant="outline"
              >
                {batchState.stopping ? "Stopping..." : "Stop"}
              </Button>
            ) : null}
            <Button disabled size="sm" variant={selection.hasRisky ? "destructive" : "default"}>
              Deleting...
            </Button>
          </>
        ) : hasRun ? (
          <>
            {failedRows.length > 0 ? (
              <Button
                disabled={isSnapshotBusyAny}
                onClick={() => {
                  void removeRows(failedRows);
                }}
                size="sm"
                variant="outline"
              >
                {failedRows.length === 1 ? "Try again" : `Try ${failedRows.length} again`}
              </Button>
            ) : null}
            {remainingCleanableCount > 0 ? (
              <Button
                disabled={isSnapshotBusyAny}
                onClick={handleContinueCleaning}
                size="sm"
                variant="outline"
              >
                Clean remaining
              </Button>
            ) : null}
            <Button
              data-alert-dialog-primary-action="true"
              disabled={isSnapshotBusyAny}
              onClick={onDone}
              size="sm"
            >
              Close
            </Button>
          </>
        ) : listError !== null ? (
          <>
            <AlertDialogClose
              data-alert-dialog-primary-action="true"
              render={<Button size="sm" variant="outline" />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              onClick={() => {
                void worktreesQuery.refetch();
              }}
              size="sm"
            >
              Try again
            </Button>
          </>
        ) : isCloseOnlyFooter ? (
          <AlertDialogClose
            data-alert-dialog-primary-action="true"
            disabled={isSnapshotBusyAny}
            render={<Button size="sm" />}
          >
            Close
          </AlertDialogClose>
        ) : (
          <>
            <AlertDialogClose
              data-alert-dialog-primary-action="true"
              disabled={isSnapshotBusyAny}
              render={<Button size="sm" variant="outline" />}
            >
              Cancel
            </AlertDialogClose>
            <Button
              disabled={isLoading || selection.count === 0 || isSnapshotBusyAny}
              onClick={() => {
                void removeRows(cleanableRows.filter((row) => selectedPaths.has(row.path)));
              }}
              size="sm"
              variant={selection.hasRisky ? "destructive" : "default"}
            >
              {`Delete ${selection.count} worktree${selection.count === 1 ? "" : "s"}`}
            </Button>
          </>
        )}
      </AlertDialogFooter>
    </>
  );
}
