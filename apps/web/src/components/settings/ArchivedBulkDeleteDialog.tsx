import { LoaderIcon } from "lucide-react";
import { useState } from "react";

import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  formatStorageByteCount,
  formatThreadCount,
  formatWorktreeCount,
  type AggregatedArchivedStorageEstimate,
  type ArchivedThreadDeleteAgeDays,
} from "./SettingsPanels.logic";

const MAX_VISIBLE_PROJECTS = 5;
const MAX_VISIBLE_WORKTREES = 5;

function formatWorktreeDisplaySegments(worktreePath: string): string {
  const normalized = worktreePath.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = normalized.split("/").filter(Boolean);
  if (parts.length >= 2) {
    return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return parts[0] ?? worktreePath;
}

export interface ArchivedBulkDeleteDialogProps {
  readonly open: boolean;
  readonly days: ArchivedThreadDeleteAgeDays;
  readonly threadCount: number;
  readonly groups: ReadonlyArray<{
    readonly projectKey: string;
    readonly projectName: string | null;
    readonly count: number;
  }>;
  readonly estimate: AggregatedArchivedStorageEstimate | null;
  readonly isEstimating: boolean;
  readonly isMeasuringWorktrees: boolean;
  readonly showEnvironmentNames: boolean;
  readonly onCancel: () => void;
  readonly onConfirm: (options: { readonly deleteOrphanedWorktrees: boolean }) => void;
}

export function ArchivedBulkDeleteDialog({
  open,
  days,
  threadCount,
  groups,
  estimate,
  isEstimating,
  isMeasuringWorktrees,
  showEnvironmentNames,
  onCancel,
  onConfirm,
}: ArchivedBulkDeleteDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onCancel();
      }}
    >
      {open ? (
        <ArchivedBulkDeleteDialogContent
          days={days}
          threadCount={threadCount}
          groups={groups}
          estimate={estimate}
          isEstimating={isEstimating}
          isMeasuringWorktrees={isMeasuringWorktrees}
          showEnvironmentNames={showEnvironmentNames}
          onConfirm={onConfirm}
        />
      ) : null}
    </AlertDialog>
  );
}

function ArchivedBulkDeleteDialogContent({
  days,
  threadCount,
  groups,
  estimate,
  isEstimating,
  isMeasuringWorktrees,
  showEnvironmentNames,
  onConfirm,
}: Omit<ArchivedBulkDeleteDialogProps, "open" | "onCancel">) {
  // Always starts unchecked so leaving the box clear never deletes worktrees.
  const [deleteOrphanedWorktrees, setDeleteOrphanedWorktrees] = useState(false);

  const visibleGroups = groups.slice(0, MAX_VISIBLE_PROJECTS);
  const remainingProjectCount = groups.length - visibleGroups.length;
  const orphanedWorktrees = estimate?.orphanedWorktrees ?? [];
  const visibleWorktrees = orphanedWorktrees.slice(0, MAX_VISIBLE_WORKTREES);
  const remainingWorktreeCount = orphanedWorktrees.length - visibleWorktrees.length;
  const hasCoveredEstimate = estimate !== null && estimate.coveredEnvironmentCount > 0;

  const worktreeSizeLabel = (() => {
    if (orphanedWorktrees.length === 0) return null;
    if (isMeasuringWorktrees) return "Measuring...";
    if (estimate === null) return null;
    if (estimate.worktreeBytesUnmeasuredCount === orphanedWorktrees.length) return null;
    const isPartial = estimate.worktreeBytesPartial || estimate.worktreeBytesUnmeasuredCount > 0;
    return `~${formatStorageByteCount(estimate.worktreeBytesKnown, isPartial)}`;
  })();

  return (
    <AlertDialogPopup className="max-w-md" data-testid="archived-bulk-delete-dialog">
      <AlertDialogHeader>
        <AlertDialogTitle>Delete {formatThreadCount(threadCount)}?</AlertDialogTitle>
        <AlertDialogDescription>
          Permanently clears conversation history for threads archived for {days}+ days. This cannot
          be undone.
        </AlertDialogDescription>
      </AlertDialogHeader>

      <div className="space-y-3 px-6 pb-4">
        {visibleGroups.length > 0 ? (
          <div className="grid gap-1 text-xs">
            {visibleGroups.map((group) => (
              <div
                key={group.projectKey}
                className="flex min-w-0 items-center justify-between gap-3"
              >
                <span className="min-w-0 truncate text-muted-foreground">
                  {group.projectName ?? "Unknown project"}
                </span>
                <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">
                  {formatThreadCount(group.count)}
                </span>
              </div>
            ))}
            {remainingProjectCount > 0 ? (
              <div className="text-xs text-muted-foreground">
                +{remainingProjectCount} more {remainingProjectCount === 1 ? "project" : "projects"}
              </div>
            ) : null}
          </div>
        ) : null}

        {hasCoveredEstimate || isEstimating ? (
          <div
            className="space-y-2 rounded-lg border border-border/80 bg-muted/40 px-3 py-2.5 text-xs"
            data-testid="archived-bulk-delete-storage-summary"
          >
            {isEstimating && !hasCoveredEstimate ? (
              <div className="flex items-center gap-2 text-muted-foreground">
                <LoaderIcon className="size-3.5 animate-spin" />
                <span>Estimating storage...</span>
              </div>
            ) : estimate ? (
              <>
                <div className="grid gap-1">
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">Files on disk</span>
                    <span className="font-mono text-[11px] font-medium tabular-nums text-foreground">
                      {estimate.fileBytes > 0
                        ? `~${formatStorageByteCount(estimate.fileBytes)}`
                        : "0 B"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground">Database history</span>
                    <span className="font-mono text-[11px] font-medium tabular-nums text-foreground">
                      {estimate.databaseBytes > 0
                        ? `~${formatStorageByteCount(estimate.databaseBytes, estimate.databaseBytesPartial)}`
                        : "0 B"}
                    </span>
                  </div>
                </div>
                {estimate.databaseBytes > 0 ||
                estimate.unmeasuredProviderCount > 0 ||
                estimate.uncoveredEnvironmentNames.length > 0 ? (
                  <div className="space-y-1 border-t border-border/60 pt-2 text-[11px] leading-relaxed text-muted-foreground">
                    {estimate.databaseBytes > 0 ? (
                      <p>
                        {estimate.anyDatabaseWithoutAutoReclaim
                          ? "Database history clears during background maintenance and frees space inside state.sqlite for reuse until compacted."
                          : "Database history clears during background maintenance."}
                      </p>
                    ) : null}
                    {estimate.unmeasuredProviderCount > 0 ? (
                      <p>Excludes external agent history (such as Codex or OpenCode).</p>
                    ) : null}
                    {estimate.uncoveredEnvironmentNames.length > 0 ? (
                      <p>
                        Excludes {estimate.uncoveredEnvironmentNames.join(", ")} (storage estimates
                        unavailable).
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        ) : null}

        {orphanedWorktrees.length > 0 ? (
          <div
            className="space-y-2 rounded-lg border border-border/80 px-3 py-2.5"
            data-testid="archived-bulk-delete-worktrees"
          >
            <label className="flex cursor-pointer items-start gap-2.5 text-sm">
              <Checkbox
                checked={deleteOrphanedWorktrees}
                onCheckedChange={(checked) => setDeleteOrphanedWorktrees(checked === true)}
                className="mt-0.5"
                data-testid="archived-bulk-delete-worktrees-checkbox"
              />
              <span className="flex min-w-0 flex-1 items-baseline justify-between gap-2">
                <span className="text-foreground">
                  Also delete {formatWorktreeCount(orphanedWorktrees.length)}
                </span>
                {worktreeSizeLabel ? (
                  <span className="inline-flex shrink-0 items-center gap-1 font-mono text-[11px] tabular-nums text-muted-foreground">
                    {isMeasuringWorktrees ? <LoaderIcon className="size-3 animate-spin" /> : null}
                    {worktreeSizeLabel}
                  </span>
                ) : null}
              </span>
            </label>
            <div className="space-y-1 pl-6 text-[11px] text-muted-foreground">
              <div className="grid gap-0.5">
                {visibleWorktrees.map((worktree) => (
                  <div
                    key={`${worktree.environmentId}:${worktree.worktreePath}`}
                    className="flex min-w-0 items-center justify-between gap-2"
                  >
                    <span className="min-w-0 truncate font-mono" title={worktree.worktreePath}>
                      {formatWorktreeDisplaySegments(worktree.worktreePath)}
                    </span>
                    {showEnvironmentNames && worktree.environmentName ? (
                      <span className="shrink-0 text-[10px] text-muted-foreground">
                        {worktree.environmentName}
                      </span>
                    ) : null}
                  </div>
                ))}
                {remainingWorktreeCount > 0 ? (
                  <div>
                    +{remainingWorktreeCount} more{" "}
                    {remainingWorktreeCount === 1 ? "worktree" : "worktrees"}
                  </div>
                ) : null}
              </div>
              <p className="leading-relaxed">
                Untracked ignored files (such as .env) in these folders cannot be recovered.
              </p>
            </div>
          </div>
        ) : null}
      </div>

      <AlertDialogFooter>
        <AlertDialogClose render={<Button variant="outline" />}>Cancel</AlertDialogClose>
        <Button
          variant="destructive"
          data-testid="archived-bulk-delete-confirm"
          onClick={() => onConfirm({ deleteOrphanedWorktrees })}
        >
          Delete {formatThreadCount(threadCount)}
        </Button>
      </AlertDialogFooter>
    </AlertDialogPopup>
  );
}
