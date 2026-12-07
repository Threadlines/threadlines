import type {
  EnvironmentId,
  ProjectId,
  VcsHandoffDirection,
  VcsHandoffMode,
} from "@threadlines/contracts";
import { formatGitErrorMessage, normalizeBranchPrefix } from "@threadlines/shared/git";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";

import { useConnectedComputerCapability } from "~/environments/computerCapabilities";
import { useEffectiveSourceControlSettings } from "~/hooks/useEnvironmentServerSetting";
import { invalidateGitQueries, vcsHandoffCheckoutMutationOptions } from "~/lib/gitReactQuery";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { SegmentedControl, SegmentedControlItem } from "../ui/segmented-control";
import { failureNotice, stackedThreadToast, toastManager } from "../ui/toast";

export interface WorktreeHandoffTarget {
  readonly environmentId: EnvironmentId;
  readonly projectId?: ProjectId | null | undefined;
  readonly cwd: string;
  readonly projectCwd: string;
  readonly worktreePath: string | null;
}

export function WorktreeHandoffDialog({
  open,
  onOpenChange,
  direction,
  target,
  currentBranch,
  changedFileCount,
  canSwitchThread,
  onSwitchCheckout,
  onCompleted,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly direction: VcsHandoffDirection;
  readonly target: WorktreeHandoffTarget;
  readonly currentBranch: string | null;
  readonly changedFileCount: number;
  readonly canSwitchThread: boolean;
  readonly onSwitchCheckout: (branch: string | null, nextWorktreePath: string | null) => void;
  readonly onCompleted: () => void;
}) {
  const queryClient = useQueryClient();
  const supportsProjectSourceControlOverrides = useConnectedComputerCapability(
    target.environmentId,
    "sourceControlProjectOverrides",
  );
  const { branchPrefix: branchPrefixSetting } = useEffectiveSourceControlSettings(
    target.environmentId,
    target.projectId,
  );
  const normalizedPrefix = normalizeBranchPrefix(branchPrefixSetting);
  const branchPlaceholder = normalizedPrefix ? `${normalizedPrefix}/worktree` : "feature/worktree";

  const isLocalToWorktree = direction === "local-to-worktree";
  const [mode, setMode] = useState<VcsHandoffMode>(isLocalToWorktree ? "move" : "copy");
  const [branchName, setBranchName] = useState("");
  const [switchThread, setSwitchThread] = useState(isLocalToWorktree);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const submittingRef = useRef(false);

  const handoffMutation = useMutation(
    vcsHandoffCheckoutMutationOptions({
      environmentId: target.environmentId,
      cwd: target.cwd,
    }),
  );
  const isBusy = isSubmitting || handoffMutation.isPending;

  const handleModeChange = (nextMode: VcsHandoffMode) => {
    if (isBusy) {
      return;
    }
    setMode(nextMode);
    setErrorMessage(null);
    if (!isLocalToWorktree) {
      setSwitchThread(nextMode === "move");
    }
  };

  const handleSubmit = async () => {
    if (submittingRef.current) {
      return;
    }
    submittingRef.current = true;
    setIsSubmitting(true);
    setErrorMessage(null);
    try {
      const trimmedBranch = branchName.trim();
      const result = await handoffMutation.mutateAsync({
        cwd: target.cwd,
        projectCwd: target.projectCwd,
        ...(supportsProjectSourceControlOverrides && target.projectId
          ? { projectId: target.projectId }
          : {}),
        direction,
        mode,
        ...(isLocalToWorktree && trimmedBranch.length > 0 ? { branchName: trimmedBranch } : {}),
      });
      await invalidateGitQueries(queryClient, { environmentId: target.environmentId });
      if (canSwitchThread && switchThread) {
        onSwitchCheckout(result.targetBranch, isLocalToWorktree ? result.targetPath : null);
      }
      onCompleted();
      onOpenChange(false);

      const fileSummary =
        result.transferredFileCount === 0
          ? "No uncommitted edits to transfer."
          : `${result.transferredFileCount} changed file${result.transferredFileCount === 1 ? "" : "s"} ${
              mode === "move" ? "moved" : "copied"
            }.`;
      toastManager.add(
        stackedThreadToast({
          type: result.warnings && result.warnings.length > 0 ? "warning" : "success",
          title: isLocalToWorktree
            ? mode === "move"
              ? "Moved changes to new worktree"
              : "Copied changes to new worktree"
            : mode === "move"
              ? "Moved changes to local checkout"
              : "Applied changes to local checkout",
          description:
            result.warnings && result.warnings.length > 0
              ? `${fileSummary} ${result.warnings[0]}`
              : result.targetBranch
                ? `${fileSummary} Branch ${result.targetBranch}.`
                : fileSummary,
        }),
      );
    } catch (error) {
      const message = formatGitErrorMessage(error);
      setErrorMessage(message);
      toastManager.add(
        failureNotice({
          title: isLocalToWorktree
            ? "Couldn't create worktree from local"
            : "Couldn't apply changes to local",
          reason: message,
        }),
      );
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const title = isLocalToWorktree ? "Move to new worktree" : "Apply changes to local";
  const description = isLocalToWorktree
    ? changedFileCount > 0
      ? `Create a managed worktree from ${currentBranch ?? "HEAD"} with your ${changedFileCount} changed file${changedFileCount === 1 ? "" : "s"}.`
      : `Create a managed worktree from ${currentBranch ?? "HEAD"}.`
    : `Apply ${changedFileCount} changed file${changedFileCount === 1 ? "" : "s"} from this worktree onto the local checkout. Local must be clean.`;

  const modeHint = isLocalToWorktree
    ? mode === "move"
      ? "Moves uncommitted changes into the new worktree and restores local after saving a recovery snapshot. Gitignored files stay untouched."
      : "Copies uncommitted changes into the new worktree and leaves the local checkout as it is."
    : mode === "move"
      ? "Applies uncommitted changes to local and cleans this worktree after saving a recovery snapshot. Gitignored files stay untouched."
      : "Copies uncommitted changes onto local and leaves this worktree untouched.";

  const submitLabel = isBusy
    ? isLocalToWorktree
      ? "Creating worktree..."
      : "Applying changes..."
    : isLocalToWorktree
      ? mode === "move"
        ? "Move to worktree"
        : "Copy to worktree"
      : mode === "move"
        ? "Move to local"
        : "Copy to local";

  return (
    <Dialog open={open} onOpenChange={(next) => !isBusy && onOpenChange(next)}>
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <DialogPanel className="space-y-4">
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-3">
              <span className="text-[13px] font-medium text-foreground">Transfer mode</span>
              <SegmentedControl
                aria-label="Transfer mode"
                size="sm"
                value={mode}
                onValueChange={handleModeChange}
              >
                <SegmentedControlItem value="move">Move</SegmentedControlItem>
                <SegmentedControlItem value="copy">Copy</SegmentedControlItem>
              </SegmentedControl>
            </div>
            <p className="text-xs leading-relaxed text-muted-foreground">{modeHint}</p>
          </div>

          {isLocalToWorktree ? (
            <div className="space-y-1.5">
              <label
                htmlFor="worktree-handoff-branch"
                className="block text-[13px] font-medium text-foreground"
              >
                Branch name (optional)
              </label>
              <Input
                id="worktree-handoff-branch"
                size="sm"
                className="font-mono text-xs"
                value={branchName}
                placeholder={branchPlaceholder}
                spellCheck={false}
                disabled={isBusy}
                onChange={(event) => setBranchName(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && !isBusy) {
                    event.preventDefault();
                    void handleSubmit();
                  }
                }}
              />
              <p className="text-xs text-muted-foreground">
                Leave blank to generate a unique branch name automatically.
              </p>
            </div>
          ) : null}

          {canSwitchThread ? (
            <label className="flex items-center gap-2.5 text-[13px] text-foreground">
              <Checkbox
                checked={switchThread}
                disabled={isBusy}
                onCheckedChange={(checked) => setSwitchThread(checked === true)}
              />
              <span>
                {isLocalToWorktree
                  ? "Switch this thread to the new worktree"
                  : "Switch this thread to the local checkout"}
              </span>
            </label>
          ) : null}

          {errorMessage !== null ? (
            <p className="rounded-lg bg-destructive/10 px-3 py-2 text-xs text-destructive-foreground">
              {errorMessage}
            </p>
          ) : null}
        </DialogPanel>
        <DialogFooter>
          <DialogClose disabled={isBusy} render={<Button variant="outline" size="sm" />}>
            Cancel
          </DialogClose>
          <Button
            type="button"
            size="sm"
            disabled={isBusy}
            onClick={() => {
              void handleSubmit();
            }}
          >
            {submitLabel}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
