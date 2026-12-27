import { scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import type { EnvironmentId, ThreadId, VcsWorktreeStatus } from "@threadlines/contracts";
import { areFilesystemPathsEqual } from "@threadlines/shared/path";
import {
  ChevronDownIcon,
  CloudIcon,
  FolderGit2Icon,
  FolderGitIcon,
  FolderIcon,
  FolderSyncIcon,
  MonitorIcon,
} from "lucide-react";
import { memo, useCallback, useMemo } from "react";

import { useThreadCheckoutSelection } from "../hooks/useThreadCheckoutSelection";
import { useThreadTitle } from "../hooks/useThreadTitle";
import { useWorktreePickup } from "../hooks/useWorktreePickup";
import { WorkingShimmer } from "./chat/WorkingShimmer";
import { lendingThreadId } from "../worktreeOrigin";
import { useComposerDraftStore, type DraftId } from "../composerDraftStore";
import { useIsMobile } from "../hooks/useMediaQuery";
import { useStore } from "../store";
import { createProjectSelectorByRef, createThreadCheckoutSelectorByRef } from "../storeSelectors";
import { worktreePathLabel } from "../worktreePickup";
import {
  type EnvMode,
  type EnvironmentOption,
  resolvePendingCheckoutSwitch,
  resolveActiveWorktreePath,
  resolveCurrentWorkspaceLabel,
  resolveEnvModeLabel,
  resolveEffectiveEnvMode,
  resolveLockedWorkspaceLabel,
  resolveRunSentence,
  WORKTREE_NEEDS_COMMIT_DESCRIPTION,
} from "./BranchToolbar.logic";
import { BranchToolbarBranchSelector } from "./BranchToolbarBranchSelector";
import { BranchToolbarCheckoutSwitchChip } from "./BranchToolbarCheckoutSwitchChip";
import { BranchToolbarEnvironmentSelector } from "./BranchToolbarEnvironmentSelector";
import { BranchToolbarEnvModeSelector } from "./BranchToolbarEnvModeSelector";
import { Button } from "./ui/button";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuRadioGroup,
  MenuRadioItem,
  MenuSeparator,
  MenuTrigger,
} from "./ui/menu";
import { Separator } from "./ui/separator";

interface BranchToolbarProps {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  draftId?: DraftId;
  onEnvModeChange: (mode: EnvMode) => void;
  /** The repository has no commits yet, so a new worktree can't be picked. */
  worktreeNeedsCommit?: boolean;
  effectiveEnvModeOverride?: EnvMode;
  activeThreadBranchOverride?: string | null;
  /** The override is the base the "New worktrees from" setting gave, not a pick. */
  activeThreadBranchOverrideFromSetting?: boolean;
  onActiveThreadBranchOverrideChange?: (
    branch: string | null,
    options?: { readonly fromSetting?: boolean },
  ) => void;
  envLocked: boolean;
  /** The branch can't be changed now (a message or goal is on its way). */
  branchLocked?: boolean;
  onCheckoutPullRequestRequest?: (reference: string) => void;
  onComposerFocusRequest?: () => void;
  availableEnvironments?: readonly EnvironmentOption[];
  onEnvironmentChange?: (environmentId: EnvironmentId) => void;
  /**
   * Offers "Set up on another computer…" in the "Runs on" picker, which then
   * shows even while the project is on one computer only.
   */
  onSetUpElsewhere?: () => void;
  /**
   * The branch a new worktree is being cut from for the thread's first
   * message. While it is set the row says so, in place of choices that can
   * no longer change anything.
   */
  preparingWorktreeFrom?: string | null;
  /** False while Git isn't installed: there is no branch to name or pick. */
  hasBranches?: boolean;
}

interface MobileRunContextSelectorProps {
  envLocked: boolean;
  envModeLocked: boolean;
  environmentId: EnvironmentId;
  availableEnvironments: readonly EnvironmentOption[] | undefined;
  showEnvironmentPicker: boolean;
  onEnvironmentChange: ((environmentId: EnvironmentId) => void) | undefined;
  onSetUpElsewhere: (() => void) | undefined;
  effectiveEnvMode: EnvMode;
  activeWorktreePath: string | null;
  /** See BranchToolbarEnvModeSelector's `sharedWorktreeOwner`. */
  sharedWorktreeOwner: string | null | undefined;
  onEnvModeChange: (mode: EnvMode) => void;
  worktreeNeedsCommit: boolean;
  /** See BranchToolbarEnvModeSelector's `existingWorktrees`. */
  existingWorktrees: ReadonlyArray<VcsWorktreeStatus>;
  projectCwd: string;
  onExistingWorktreeSelect: (worktree: VcsWorktreeStatus) => void;
}

const MobileRunContextSelector = memo(function MobileRunContextSelector({
  envLocked,
  envModeLocked,
  environmentId,
  availableEnvironments,
  showEnvironmentPicker,
  onEnvironmentChange,
  onSetUpElsewhere,
  effectiveEnvMode,
  activeWorktreePath,
  sharedWorktreeOwner,
  onEnvModeChange,
  worktreeNeedsCommit,
  existingWorktrees,
  projectCwd,
  onExistingWorktreeSelect,
}: MobileRunContextSelectorProps) {
  const activeEnvironment = useMemo(
    () => availableEnvironments?.find((env) => env.environmentId === environmentId) ?? null,
    [availableEnvironments, environmentId],
  );
  const WorkspaceIcon =
    effectiveEnvMode === "worktree"
      ? FolderGit2Icon
      : activeWorktreePath
        ? FolderGitIcon
        : FolderIcon;
  const workspaceLabel = envModeLocked
    ? resolveLockedWorkspaceLabel(activeWorktreePath, sharedWorktreeOwner !== undefined)
    : effectiveEnvMode === "worktree"
      ? resolveEnvModeLabel("worktree")
      : resolveCurrentWorkspaceLabel(activeWorktreePath);
  const isLocked = envLocked || envModeLocked;
  const EnvironmentIcon = activeEnvironment?.isPrimary ? MonitorIcon : CloudIcon;
  const icon = showEnvironmentPicker ? (
    // Button's base styles apply `-mx-0.5` to descendant SVGs, which eats 4px
    // out of whatever gap we set. mx-0! cancels that so gap-0.5 reads as 2px.
    <span className="inline-flex shrink-0 items-center gap-0.5">
      <EnvironmentIcon className="size-3 shrink-0 mx-0!" />
      <WorkspaceIcon className="size-3 shrink-0 mx-0!" />
    </span>
  ) : (
    <WorkspaceIcon className="size-3 shrink-0" />
  );
  const triggerContent = (
    <>
      {icon}
      <span className="min-w-0 truncate">
        {showEnvironmentPicker ? (activeEnvironment?.label ?? "Run on") : workspaceLabel}
      </span>
    </>
  );

  if (isLocked) {
    return (
      <span className="inline-flex min-w-0 max-w-[48%] flex-1 items-center justify-start gap-1 rounded-md border border-transparent px-[calc(--spacing(2)-1px)] text-sm font-medium text-muted-foreground/70 desktop:hidden">
        {triggerContent}
      </span>
    );
  }

  return (
    <Menu>
      <MenuTrigger
        render={<Button variant="ghost" size="xs" />}
        className="min-w-0 max-w-[48%] flex-1 justify-start text-muted-foreground/70 hover:text-foreground/80 desktop:hidden"
      >
        {triggerContent}
        <ChevronDownIcon className="size-3 shrink-0 opacity-50" />
      </MenuTrigger>
      <MenuPopup align="start" side="top" className="w-64">
        {showEnvironmentPicker && availableEnvironments && onEnvironmentChange ? (
          <>
            <MenuGroup>
              <MenuGroupLabel>Run on</MenuGroupLabel>
              <MenuRadioGroup
                value={environmentId}
                onValueChange={(value) => onEnvironmentChange(value as EnvironmentId)}
              >
                {availableEnvironments.map((env) => {
                  const Icon = env.isPrimary ? MonitorIcon : CloudIcon;
                  return (
                    <MenuRadioItem
                      key={env.environmentId}
                      disabled={envLocked}
                      value={env.environmentId}
                    >
                      <span className="flex min-w-0 items-center gap-1.5">
                        <Icon className="size-3" />
                        <span className="min-w-0 truncate">{env.label}</span>
                      </span>
                    </MenuRadioItem>
                  );
                })}
              </MenuRadioGroup>
              {onSetUpElsewhere && !envLocked ? (
                <MenuItem onClick={onSetUpElsewhere} data-testid="runs-on-set-up-elsewhere">
                  <span className="flex min-w-0 items-center gap-1.5">
                    <FolderSyncIcon className="size-3" />
                    <span className="min-w-0 truncate">Set up on another computer…</span>
                  </span>
                </MenuItem>
              ) : null}
            </MenuGroup>
            <MenuSeparator />
          </>
        ) : null}
        <MenuGroup>
          <MenuGroupLabel>Workspace</MenuGroupLabel>
          <MenuRadioGroup
            value={effectiveEnvMode}
            onValueChange={(value) => onEnvModeChange(value as EnvMode)}
          >
            <MenuRadioItem disabled={envModeLocked} value="local">
              <span className="flex min-w-0 items-center gap-1.5">
                {activeWorktreePath ? (
                  <FolderGitIcon className="size-3" />
                ) : (
                  <FolderIcon className="size-3" />
                )}
                <span className="min-w-0 truncate">
                  {resolveCurrentWorkspaceLabel(activeWorktreePath)}
                </span>
              </span>
            </MenuRadioItem>
            <MenuRadioItem disabled={envModeLocked || worktreeNeedsCommit} value="worktree">
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className="flex min-w-0 items-center gap-1.5">
                  <FolderGit2Icon className="size-3" />
                  <span className="min-w-0 truncate">{resolveEnvModeLabel("worktree")}</span>
                </span>
                {worktreeNeedsCommit ? (
                  <span className="min-w-0 truncate ps-[1.125rem] text-xs text-muted-foreground">
                    {WORKTREE_NEEDS_COMMIT_DESCRIPTION}
                  </span>
                ) : null}
              </span>
            </MenuRadioItem>
          </MenuRadioGroup>
        </MenuGroup>
        {!envModeLocked && existingWorktrees.length > 0 ? (
          <>
            <MenuSeparator />
            <MenuGroup>
              <MenuGroupLabel>Existing worktree</MenuGroupLabel>
              {existingWorktrees.map((worktree) => (
                <MenuItem key={worktree.path} onClick={() => onExistingWorktreeSelect(worktree)}>
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <FolderGitIcon className="size-3 shrink-0" />
                      <span className="min-w-0 truncate">{worktree.refName ?? "Detached"}</span>
                    </span>
                    <span className="min-w-0 truncate ps-[1.125rem] text-xs text-muted-foreground">
                      {worktreePathLabel(worktree.path, projectCwd)}
                    </span>
                  </span>
                </MenuItem>
              ))}
            </MenuGroup>
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
});

export const BranchToolbar = memo(function BranchToolbar({
  environmentId,
  threadId,
  draftId,
  onEnvModeChange,
  worktreeNeedsCommit = false,
  effectiveEnvModeOverride,
  activeThreadBranchOverride,
  activeThreadBranchOverrideFromSetting,
  onActiveThreadBranchOverrideChange,
  envLocked,
  branchLocked = false,
  onCheckoutPullRequestRequest,
  onComposerFocusRequest,
  availableEnvironments,
  onEnvironmentChange,
  onSetUpElsewhere,
  preparingWorktreeFrom,
  hasBranches = true,
}: BranchToolbarProps) {
  const threadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const serverThreadSelector = useMemo(
    () => createThreadCheckoutSelectorByRef(threadRef),
    [threadRef],
  );
  const serverThread = useStore(serverThreadSelector);
  const draftThread = useComposerDraftStore((store) =>
    draftId ? store.getDraftSession(draftId) : store.getDraftThreadByRef(threadRef),
  );
  const activeProjectRef = serverThread
    ? scopeProjectRef(serverThread.environmentId, serverThread.projectId)
    : draftThread
      ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
      : null;
  const activeProjectSelector = useMemo(
    () => createProjectSelectorByRef(activeProjectRef),
    [activeProjectRef],
  );
  const activeProject = useStore(activeProjectSelector);
  const hasActiveThread = serverThread !== undefined || draftThread !== null;
  const storedWorktreePath = serverThread?.worktreePath ?? draftThread?.worktreePath ?? null;
  const activeWorktreePath = resolveActiveWorktreePath(
    activeProject?.cwd ?? null,
    storedWorktreePath,
  );
  // Display-only: when the agent moved the session's working directory
  // (effectiveCwd diverged), the workspace label follows it so the footer
  // matches the source-control surfaces. Mode/lock semantics stay keyed to
  // the configured worktree.
  const displayWorktreePath = serverThread?.effectiveCwd ?? activeWorktreePath;
  // A worktree another thread lent it (ThreadWorktreeOrigin), while its
  // session works there: the label says it is shared, and whose it is.
  const worktreeLenderId =
    serverThread?.effectiveCwd == null && activeWorktreePath !== null
      ? lendingThreadId(serverThread?.worktreeOrigin)
      : null;
  const worktreeLenderTitle = useThreadTitle(environmentId, worktreeLenderId);
  const sharedWorktreeOwner = worktreeLenderId === null ? undefined : worktreeLenderTitle;
  // A checkout switch only takes effect on the next turn, so say so while the
  // live session still runs in the checkout it started in.
  const pendingCheckoutSwitch = resolvePendingCheckoutSwitch({
    sessionCheckoutCwd: serverThread?.session?.checkoutCwd ?? null,
    sessionStatus: serverThread?.session?.orchestrationStatus ?? null,
    pendingBackgroundTaskCount: serverThread?.session?.pendingBackgroundTaskCount ?? 0,
    activeProjectCwd: activeProject?.cwd ?? null,
    activeWorktreePath,
  });
  const effectiveEnvMode =
    effectiveEnvModeOverride ??
    resolveEffectiveEnvMode({
      activeWorktreePath,
      hasServerThread: serverThread !== undefined,
      draftThreadEnvMode: draftThread?.envMode,
    });
  const envModeLocked = envLocked || (serverThread !== undefined && activeWorktreePath !== null);

  // The repository's worktrees made outside Threadlines, while the workspace
  // can still be chosen. A draft is pointed
  // at the one picked; a saved thread that has not started moves into it.
  const setDraftThreadContext = useComposerDraftStore((store) => store.setDraftThreadContext);
  const { candidates: pickupCandidates } = useWorktreePickup({
    projectRef: activeProject?.kind === "workspace" ? activeProjectRef : null,
    projectCwd: activeProject?.cwd ?? null,
    enabled: hasActiveThread && !envModeLocked,
  });
  // The one the thread is pointed at already is "Current worktree" above them.
  const existingWorktrees = useMemo(
    () =>
      activeWorktreePath === null
        ? pickupCandidates
        : pickupCandidates.filter(
            (worktree) => !areFilesystemPathsEqual(worktree.path, activeWorktreePath),
          ),
    [activeWorktreePath, pickupCandidates],
  );
  const selectServerThreadCheckout = useThreadCheckoutSelection({
    threadRef: serverThread ? threadRef : null,
    thread: serverThread ?? null,
  });
  const onExistingWorktreeSelect = useCallback(
    (worktree: VcsWorktreeStatus) => {
      if (serverThread !== undefined) {
        selectServerThreadCheckout(worktree.refName, worktree.path, { existingWorktree: true });
      } else {
        setDraftThreadContext(draftId ?? threadRef, {
          branch: worktree.refName,
          worktreePath: worktree.path,
          existingWorktree: true,
          envMode: "worktree",
        });
      }
      onComposerFocusRequest?.();
    },
    [
      draftId,
      onComposerFocusRequest,
      selectServerThreadCheckout,
      serverThread,
      setDraftThreadContext,
      threadRef,
    ],
  );

  // Two computers to pick from, or one and a way to add another.
  const showEnvironmentPicker = Boolean(
    availableEnvironments &&
    onEnvironmentChange &&
    (availableEnvironments.length > 1 || (onSetUpElsewhere && availableEnvironments.length > 0)),
  );
  const isMobile = useIsMobile();

  if (!hasActiveThread || !activeProject) return null;

  // The first message's worktree is being cut: where the thread runs is
  // settled, so the row reads as that work, in the working line's shimmer.
  if (preparingWorktreeFrom) {
    return (
      <div
        className="mx-auto w-full max-w-4xl px-3 pt-1.5 text-xs leading-5 sm:px-3.5"
        role="status"
        data-testid="branch-toolbar-preparing"
      >
        <WorkingShimmer
          className="wrap-anywhere"
          text={`Preparing a new worktree from ${preparingWorktreeFrom}`}
        />
      </div>
    );
  }

  // A thread that has not started yet states where it will run as a sentence,
  // each choice a picker set in the words. Once it is a real thread the row is
  // status more than choice, and it goes back to compact chips.
  if (serverThread === undefined && !isMobile) {
    const sentence = resolveRunSentence({ effectiveEnvMode, activeWorktreePath });
    return (
      // Running text, not a flex row: the words and pickers wrap like a
      // sentence and read as one to a screen reader or a copy.
      <div
        className="mx-auto w-full max-w-4xl px-3 pt-1.5 text-xs leading-5 text-muted-foreground sm:px-3.5"
        data-testid="branch-toolbar-sentence"
      >
        Runs{" "}
        {showEnvironmentPicker && availableEnvironments && onEnvironmentChange ? (
          <>
            on{" "}
            <BranchToolbarEnvironmentSelector
              presentation="sentence"
              envLocked={envLocked}
              environmentId={environmentId}
              availableEnvironments={availableEnvironments}
              onEnvironmentChange={onEnvironmentChange}
              onSetUpElsewhere={onSetUpElsewhere}
            />{" "}
          </>
        ) : null}
        in{" "}
        <BranchToolbarEnvModeSelector
          presentation="sentence"
          envLocked={envModeLocked}
          effectiveEnvMode={effectiveEnvMode}
          activeWorktreePath={displayWorktreePath}
          onEnvModeChange={onEnvModeChange}
          worktreeNeedsCommit={worktreeNeedsCommit}
          existingWorktrees={existingWorktrees}
          projectCwd={activeProject.cwd}
          onExistingWorktreeSelect={onExistingWorktreeSelect}
        />
        {hasBranches ? (
          <>
            {" "}
            {sentence.branchPreposition}{" "}
            <BranchToolbarBranchSelector
              presentation="sentence"
              environmentId={environmentId}
              threadId={threadId}
              {...(draftId ? { draftId } : {})}
              envLocked={envLocked}
              locked={branchLocked}
              {...(effectiveEnvModeOverride ? { effectiveEnvModeOverride } : {})}
              {...(activeThreadBranchOverride !== undefined ? { activeThreadBranchOverride } : {})}
              {...(activeThreadBranchOverrideFromSetting
                ? { activeThreadBranchOverrideFromSetting }
                : {})}
              {...(onActiveThreadBranchOverrideChange
                ? { onActiveThreadBranchOverrideChange }
                : {})}
              {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
              {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
            />
          </>
        ) : null}
        .
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-4xl items-center gap-2 px-2.5 pt-1 sm:px-3">
      {isMobile ? (
        <MobileRunContextSelector
          envLocked={envLocked}
          envModeLocked={envModeLocked}
          environmentId={environmentId}
          availableEnvironments={availableEnvironments}
          showEnvironmentPicker={showEnvironmentPicker}
          onEnvironmentChange={onEnvironmentChange}
          onSetUpElsewhere={onSetUpElsewhere}
          effectiveEnvMode={effectiveEnvMode}
          activeWorktreePath={displayWorktreePath}
          sharedWorktreeOwner={sharedWorktreeOwner}
          onEnvModeChange={onEnvModeChange}
          worktreeNeedsCommit={worktreeNeedsCommit}
          existingWorktrees={existingWorktrees}
          projectCwd={activeProject.cwd}
          onExistingWorktreeSelect={onExistingWorktreeSelect}
        />
      ) : (
        <div className="flex min-w-0 shrink-0 items-center gap-1">
          {showEnvironmentPicker && availableEnvironments && onEnvironmentChange && (
            <>
              <BranchToolbarEnvironmentSelector
                envLocked={envLocked}
                environmentId={environmentId}
                availableEnvironments={availableEnvironments}
                onEnvironmentChange={onEnvironmentChange}
                onSetUpElsewhere={onSetUpElsewhere}
              />
              <Separator orientation="vertical" className="mx-0.5 h-3.5!" />
            </>
          )}
          <BranchToolbarEnvModeSelector
            envLocked={envModeLocked}
            effectiveEnvMode={effectiveEnvMode}
            activeWorktreePath={displayWorktreePath}
            sharedWorktreeOwner={sharedWorktreeOwner}
            onEnvModeChange={onEnvModeChange}
            worktreeNeedsCommit={worktreeNeedsCommit}
            existingWorktrees={existingWorktrees}
            projectCwd={activeProject.cwd}
            onExistingWorktreeSelect={onExistingWorktreeSelect}
          />
        </div>
      )}

      {pendingCheckoutSwitch ? (
        <BranchToolbarCheckoutSwitchChip
          environmentId={environmentId}
          threadId={threadId}
          pendingCheckoutSwitch={pendingCheckoutSwitch}
        />
      ) : null}

      {hasBranches ? (
        <BranchToolbarBranchSelector
          className={
            pendingCheckoutSwitch
              ? "min-w-0 flex-1 justify-end desktop:flex-none"
              : "min-w-0 flex-1 justify-end desktop:ml-auto desktop:flex-none"
          }
          environmentId={environmentId}
          threadId={threadId}
          {...(draftId ? { draftId } : {})}
          envLocked={envLocked}
          locked={branchLocked}
          {...(effectiveEnvModeOverride ? { effectiveEnvModeOverride } : {})}
          {...(activeThreadBranchOverride !== undefined ? { activeThreadBranchOverride } : {})}
          {...(activeThreadBranchOverrideFromSetting
            ? { activeThreadBranchOverrideFromSetting }
            : {})}
          {...(onActiveThreadBranchOverrideChange ? { onActiveThreadBranchOverrideChange } : {})}
          {...(onCheckoutPullRequestRequest ? { onCheckoutPullRequestRequest } : {})}
          {...(onComposerFocusRequest ? { onComposerFocusRequest } : {})}
        />
      ) : null}
    </div>
  );
});
