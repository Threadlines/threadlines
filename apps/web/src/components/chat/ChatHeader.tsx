import {
  type EnvironmentId,
  type EditorId,
  type OutsideAgentRef,
  type ProviderDriverKind,
  type ProviderInstanceId,
  type ThreadId,
  type ProjectScript,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@threadlines/contracts";
import type { OrchestrationWorkflowRun } from "@threadlines/contracts";
import { memo, useCallback, useRef, useState } from "react";
import {
  CornerDownRightIcon,
  FolderInputIcon,
  FolderOpenIcon,
  CrownIcon,
  GitForkIcon,
  GlobeIcon,
  MessagesSquareIcon,
  PanelRightIcon,
  TerminalSquareIcon,
} from "lucide-react";
import { Button } from "../ui/button";
import { Tooltip, TooltipPopup, TooltipTrigger, TooltipWrapper } from "../ui/tooltip";
import type { ProjectChecksDialogProps } from "../ProjectChecksDialog";
import type { WorktreePortsDialogProps } from "../WorktreePortsDialog";
import ProjectScriptsControl, { type NewProjectScriptInput } from "../ProjectScriptsControl";
import { Toggle } from "../ui/toggle";
import { SidebarOpenTrigger } from "../ui/sidebar";
import { ProjectCrumbMenu } from "./ProjectCrumbMenu";
import { ThreadTitleMenu } from "./ThreadTitleMenu";
import { openActiveFileViewer } from "../../fileViewerStore";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { ThreadActivityPopover } from "./ThreadActivityPopover";
import type { ThreadTaskProgressState } from "./threadActivityProgress";
import type { ThreadBackgroundRunItem } from "./threadActivity";
import type { LiveAgentIndicator } from "./agentsPanel.logic";
import { HeaderAgentFaces } from "./HeaderAgentFaces";
import { HeaderSourceChanges } from "./HeaderSourceChanges";
import type { WorkingTreeChanges } from "../ChatView.logic";
import { cn } from "../../lib/utils";
import { useComputerLabel } from "../sidebar/linkedComputers";
import { useTitleBarHeaderRef } from "../sidebar/titleBarSlot";
import { outsideOriginDescription } from "../../environments/outsideAgents/outsideAgents.logic";
import { OutsideOriginMark } from "../outsideAgents/AssistantMark";
import { useWindowDragPress } from "../../hooks/useWindowDragPress";
import { LeadChatCard } from "./LeadChatHints";

export interface ForkHeaderContext {
  readonly sourceThreadId: ThreadId;
  readonly sourceThreadTitle: string;
}

/** Child threads: the thread whose agent started this one, on whichever computer. */
export interface ParentThreadHeaderContext {
  readonly parentThreadRef: ScopedThreadRef;
  readonly parentThreadTitle: string;
  /**
   * The parent's computer when it runs on another one than this thread
   * ("Started by Ship the release on Mac mini"), with the name the thread was
   * told when it started; null on the same computer.
   */
  readonly parentComputer: {
    readonly environmentId: EnvironmentId;
    readonly lastKnownLabel: string;
  } | null;
  /**
   * Whether the app has the parent thread to open. False for a parent on a
   * computer this app isn't connected to: the chip then only names it.
   */
  readonly canOpen: boolean;
}

interface ChatHeaderProps {
  activeThreadEnvironmentId: EnvironmentId;
  activeThreadTitle: string;
  activeProjectName: string | undefined;
  isGeneralChat?: boolean | undefined;
  isGitRepo: boolean;
  /** There is no Git to run on the project's computer. */
  gitMissing?: boolean;
  /** Git won't open the repository here: another account owns the folder. */
  gitUntrusted?: boolean;
  /** The folder the project crumb's menu acts on: the thread's worktree or
   *  saved General Chat scratch folder when it has one. Null for unsent draft
   *  General Chats and threads without a project, whose crumb is a label. */
  openInCwd: string | null;
  /** The project's own folder, which the crumb's icon is read from and its
   *  menu offers as "Main project" from a worktree. Null wherever `openInCwd` is. */
  projectCwd: string | null;
  /** The branch checked out in `openInCwd`, naming the worktree in the menu. */
  checkoutBranch: string | null;
  activeProjectScripts: ProjectScript[] | undefined;
  preferredScriptId: string | null;
  keybindings: ResolvedKeybindingsConfig;
  availableEditors: ReadonlyArray<EditorId>;
  terminalAvailable: boolean;
  terminalOpen: boolean;
  terminalToggleShortcutLabel: string | null;
  railToggleShortcutLabel: string | null;
  /** Whether the right rail is showing, on any of its tabs or the launcher. */
  railOpen: boolean;
  /** False for capability-gated threads (General Chats) even when a project
   *  name exists: the rail still opens, just without its Source tab. */
  sourceControlAvailable: boolean;
  /** False where the browser panel cannot open (e.g. non-Electron web without remote preview). */
  browserAvailable: boolean;
  browserOpen: boolean;
  /** Uncommitted work in the checkout, shown as its own count that opens the
   *  Source tab. Null when the tree is clean or the status has not loaded. */
  workingTreeChanges: WorkingTreeChanges | null;
  /**
   * Commits the branch is behind its upstream, shown beside the change count;
   * ⌘-clicking or right-clicking it pulls without opening the Source tab. Null when there is
   * nothing to pull or the status has not loaded.
   */
  remoteBehindCount: number | null;
  /** Subagents running right now, drawn as faces. Null when nothing is live. */
  liveAgents: LiveAgentIndicator | null;
  /** The provider the thread's subagents run on; their faces carry its mark. */
  agentProviderInstanceId: ProviderInstanceId | null;
  agentProviderDriverKind: ProviderDriverKind | null;
  /** False for unsent draft General Chats before their scratch folder exists. */
  fileBrowserAvailable: boolean;
  taskProgress: ThreadTaskProgressState | null;
  forkContext: ForkHeaderContext | null;
  /** Set on a thread another thread's agent started; it stays after separating. */
  parentContext?: ParentThreadHeaderContext | null | undefined;
  /** The thread is its project's lead chat. */
  isLeadChat?: boolean | undefined;
  /** Set on a thread an agent outside Threadlines started. */
  outsideOrigin?: OutsideAgentRef | null | undefined;
  backgroundRuns: ReadonlyArray<ThreadBackgroundRunItem>;
  /** The thread the background runs belong to; where their output is read from. */
  activeThreadRef: ScopedThreadRef | null;
  /**
   * The thread whose menu the title opens (the one its sidebar row opens on a
   * right-click). Null where no row would offer one: a draft, a General Chat,
   * an archived thread. The title is then plain text.
   */
  threadMenuRef?: ScopedThreadRef | null | undefined;
  onRunProjectScript: (script: ProjectScript) => void;
  onAddProjectScript: (input: NewProjectScriptInput) => Promise<void>;
  onUpdateProjectScript: (scriptId: string, input: NewProjectScriptInput) => Promise<void>;
  onDeleteProjectScript: (scriptId: string) => Promise<void>;
  checksSetup?: Omit<ProjectChecksDialogProps, "scripts"> | undefined;
  /** Turns on exactly these scripts as checks. Absent where a project can have only one. */
  onSetProjectChecks?: ((scriptIds: ReadonlySet<string>) => Promise<void>) | undefined;
  /** Absent where the project has no worktrees or its computer gives them no ports. */
  worktreePorts?: WorktreePortsDialogProps | undefined;
  verificationPaused?: boolean | undefined;
  verificationRunning?: boolean | undefined;
  onRunVerification?: (() => void) | undefined;
  onToggleVerificationPaused?: ((paused: boolean) => void) | undefined;
  onToggleBackgroundRunTerminal: (terminalId: string) => void;
  onStopBackgroundRun: (run: ThreadBackgroundRunItem) => void;
  /** Workflow runs still going, for the activity list. */
  workflowRuns?: ReadonlyArray<OrchestrationWorkflowRun> | undefined;
  onOpenWorkflowRun?: ((taskId: string) => void) | undefined;
  onStopWorkflowRun?: ((taskId: string) => void) | undefined;
  onViewProposedPlan?: (() => void) | undefined;
  onImplementProposedPlan?: (() => void) | undefined;
  onDismissProposedPlan?: (() => void) | undefined;
  onOpenForkSourceThread: (threadId: ThreadId) => void;
  /** Opens the thread that started this one, on its own computer. */
  onOpenParentThread?: ((parent: ScopedThreadRef) => void) | undefined;
  onToggleTerminal: () => void;
  onToggleRail: () => void;
  onToggleBrowser: () => void;
  /** Opens (or focuses) the rail's Source tab; the change count's action. */
  onOpenSourceTab: () => void;
  /** Opens (or focuses) the rail's Agents tab; the agent faces' action. */
  onOpenAgentsTab: () => void;
  /** Present only for General Chat threads that can continue into a project. */
  onContinueInProject?: ((event: React.MouseEvent<HTMLButtonElement>) => void) | undefined;
  continueInProjectDisabledReason?: string | null;
}

/** Panel toggles carry no border, pressed or not: an open panel reads as a
 *  filled control, the way a hovered one reads as a tinted one. */
const HEADER_TOGGLE_CLASS =
  "shrink-0 text-muted-foreground hover:text-foreground data-pressed:border-transparent data-pressed:text-foreground dark:data-pressed:border-transparent";

/** Icon buttons that launch something rather than show a panel. */
const HEADER_ICON_BUTTON_CLASS = "shrink-0 text-muted-foreground hover:text-foreground";

export function shouldShowOpenInEditor(input: {
  readonly activeProjectName: string | undefined;
  readonly activeThreadEnvironmentId: EnvironmentId;
  readonly primaryEnvironmentId: EnvironmentId | null;
}): boolean {
  return (
    Boolean(input.activeProjectName) &&
    input.primaryEnvironmentId !== null &&
    input.activeThreadEnvironmentId === input.primaryEnvironmentId
  );
}

export function resolveContinueInProjectHeaderState(disabledReason: string | null | undefined): {
  readonly disabled: boolean;
  readonly tooltip: string;
} {
  const disabled = typeof disabledReason === "string" && disabledReason.length > 0;
  return {
    disabled,
    tooltip: disabled ? disabledReason : "Start a project thread seeded with this chat",
  };
}

const STARTED_BY_CHIP_CLASS =
  "translate-y-px inline-flex h-6 min-w-0 shrink-0 items-center rounded-md border border-border/70 bg-muted/45 px-1.5 text-[11px] leading-none text-muted-foreground transition-colors";

/**
 * Child threads: the thread whose agent started this one, as a chip after the
 * title ("Started by Ship the release on Mac mini" when it runs on another
 * computer). It opens that thread while the app has it; a parent on a
 * computer this app isn't connected to is only named.
 */
function StartedByChip({
  parent,
  onOpen,
}: {
  parent: ParentThreadHeaderContext;
  onOpen: ((parent: ScopedThreadRef) => void) | undefined;
}) {
  const interactive = parent.canOpen && onOpen !== undefined;
  const dragPress = useWindowDragPress({ enabled: interactive });
  const computerLabel = useComputerLabel();
  const parentComputerLabel =
    parent.parentComputer === null
      ? null
      : computerLabel(parent.parentComputer.environmentId, parent.parentComputer.lastKnownLabel);
  const sentence =
    parentComputerLabel === null
      ? `Started by ${parent.parentThreadTitle}`
      : `Started by ${parent.parentThreadTitle} on ${parentComputerLabel}`;
  const content = (
    <span className="inline-flex min-w-0 items-center gap-1">
      <CornerDownRightIcon aria-hidden="true" className="size-3 shrink-0" />
      <span className="hidden sm:inline">Started by</span>
      <span className="max-w-28 truncate text-foreground/80 sm:max-w-40">
        {parent.parentThreadTitle}
      </span>
      {parentComputerLabel !== null ? (
        <span className="hidden max-w-32 truncate sm:inline">on {parentComputerLabel}</span>
      ) : null}
    </span>
  );
  if (!interactive) {
    return (
      <span
        data-testid="chat-header-started-by"
        className={cn(STARTED_BY_CHIP_CLASS, "cursor-default")}
        title={sentence}
      >
        <span className="sr-only">{sentence}</span>
        <span aria-hidden="true" className="inline-flex min-w-0">
          {content}
        </span>
      </span>
    );
  }
  return (
    <button
      {...(dragPress ?? {})}
      type="button"
      data-testid="chat-header-started-by"
      className={cn(
        STARTED_BY_CHIP_CLASS,
        "hover:border-border hover:bg-muted/70 hover:text-foreground",
      )}
      onClick={() => onOpen(parent.parentThreadRef)}
      aria-label={`Open the thread that started this one: ${parent.parentThreadTitle}`}
      title={sentence}
    >
      {content}
    </button>
  );
}

function ForkedFromChip({
  forkContext,
  onOpen,
}: {
  readonly forkContext: ForkHeaderContext;
  readonly onOpen: (threadId: ThreadId) => void;
}) {
  const dragPress = useWindowDragPress();
  return (
    <button
      {...(dragPress ?? {})}
      type="button"
      className="translate-y-px inline-flex h-6 min-w-0 shrink-0 items-center rounded-md px-1.5 text-[11px] leading-none text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
      onClick={() => onOpen(forkContext.sourceThreadId)}
      aria-label={`Open source thread: ${forkContext.sourceThreadTitle}`}
      title={`Forked from ${forkContext.sourceThreadTitle}`}
    >
      <span className="inline-flex min-w-0 items-center gap-1">
        <GitForkIcon aria-hidden="true" className="size-3 shrink-0" />
        <span className="hidden sm:inline">Forked from</span>
        <span className="max-w-28 truncate text-foreground/80 sm:max-w-40">
          {forkContext.sourceThreadTitle}
        </span>
      </span>
    </button>
  );
}

function LeadChatChip({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const [open, setOpen] = useState(false);
  const draggingRef = useRef(false);
  const dragPress = useWindowDragPress({
    onDragStart: () => {
      draggingRef.current = true;
      setOpen(false);
    },
    onDragEnd: () => {
      draggingRef.current = false;
    },
  });
  const handleOpenChange = useCallback((next: boolean) => {
    if (next && draggingRef.current) return;
    setOpen(next);
  }, []);
  return (
    <LeadChatCard
      threadRef={threadRef}
      open={open}
      onOpenChange={handleOpenChange}
      renderTrigger={(showCard) => (
        <button
          {...(dragPress ?? {})}
          type="button"
          data-testid="lead-chat-chip"
          className={STARTED_BY_CHIP_CLASS}
          onClick={showCard}
        >
          <span className="inline-flex min-w-0 items-center gap-1">
            <CrownIcon aria-hidden="true" className="size-3 shrink-0" />
            Lead chat
          </span>
        </button>
      )}
    />
  );
}

function ContinueInProjectButton({
  state,
  onContinueInProject,
}: {
  readonly state: ReturnType<typeof resolveContinueInProjectHeaderState>;
  readonly onContinueInProject: (event: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  const dragPress = useWindowDragPress();
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            {...(dragPress ?? {})}
            type="button"
            aria-label="Continue in project"
            aria-disabled={state.disabled || undefined}
            data-disabled={state.disabled ? "true" : undefined}
            className={cn(
              "inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-[11px] transition-colors",
              state.disabled
                ? "cursor-default text-muted-foreground/70 opacity-70"
                : "cursor-pointer text-foreground/85 hover:bg-accent hover:text-foreground",
            )}
            onClick={state.disabled ? undefined : onContinueInProject}
          >
            <FolderInputIcon className="size-3.5" />
            <span className="max-sm:hidden">Continue in project</span>
          </button>
        }
      />
      <TooltipPopup side="bottom">{state.tooltip}</TooltipPopup>
    </Tooltip>
  );
}

/**
 * A thread an agent outside Threadlines started: its mark and name after the
 * title, plain text rather than a chip (it opens nothing), and the full
 * sentence on hover. The name is the one it had when the thread started.
 */
function OutsideOriginLabel({ origin }: { origin: OutsideAgentRef }) {
  const sentence = outsideOriginDescription(origin);
  return (
    <TooltipWrapper tooltip={sentence}>
      <span
        data-testid="chat-header-outside-origin"
        className="inline-flex min-w-0 shrink-0 cursor-default items-center gap-1 text-xs leading-none text-muted-foreground"
      >
        <span className="sr-only">{sentence}</span>
        <span aria-hidden="true" className="inline-flex min-w-0 items-center gap-1">
          <OutsideOriginMark origin={origin} className="size-3.5" />
          <span className="max-w-28 truncate text-foreground/80 sm:max-w-40">{origin.name}</span>
        </span>
      </span>
    </TooltipWrapper>
  );
}

export const ChatHeader = memo(function ChatHeader({
  activeThreadEnvironmentId,
  activeThreadTitle,
  activeProjectName,
  isGeneralChat = false,
  isGitRepo,
  gitMissing = false,
  gitUntrusted = false,
  openInCwd,
  projectCwd,
  checkoutBranch,
  activeProjectScripts,
  preferredScriptId,
  keybindings,
  availableEditors,
  terminalAvailable,
  terminalOpen,
  terminalToggleShortcutLabel,
  railToggleShortcutLabel,
  railOpen,
  sourceControlAvailable,
  browserAvailable,
  browserOpen,
  onToggleBrowser,
  workingTreeChanges,
  remoteBehindCount,
  liveAgents,
  agentProviderInstanceId,
  agentProviderDriverKind,
  fileBrowserAvailable,
  taskProgress,
  forkContext,
  parentContext = null,
  isLeadChat = false,
  outsideOrigin = null,
  backgroundRuns,
  activeThreadRef,
  threadMenuRef = null,
  onRunProjectScript,
  onAddProjectScript,
  onUpdateProjectScript,
  onDeleteProjectScript,
  checksSetup,
  onSetProjectChecks,
  worktreePorts,
  verificationPaused,
  verificationRunning,
  onRunVerification,
  onToggleVerificationPaused,
  onToggleBackgroundRunTerminal,
  onStopBackgroundRun,
  workflowRuns,
  onOpenWorkflowRun,
  onStopWorkflowRun,
  onViewProposedPlan,
  onImplementProposedPlan,
  onDismissProposedPlan,
  onOpenForkSourceThread,
  onOpenParentThread,
  onToggleTerminal,
  onToggleRail,
  onOpenSourceTab,
  onOpenAgentsTab,
  onContinueInProject,
  continueInProjectDisabledReason,
}: ChatHeaderProps) {
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canOpenInEditor = shouldShowOpenInEditor({
    activeProjectName,
    activeThreadEnvironmentId,
    primaryEnvironmentId,
  });
  const continueInProjectState = resolveContinueInProjectHeaderState(
    continueInProjectDisabledReason,
  );
  // The divider splits launchers from the views on its right; with nothing on
  // its left it would only hang there. A narrow header drops it for the title.
  const hasLaunchers =
    activeProjectScripts !== undefined || fileBrowserAvailable || onContinueInProject !== undefined;
  // Tells the title row how narrow this header can get: every chip and button
  // at its width, the title at the room ChatView keeps for it.
  const titleBarHeaderRef = useTitleBarHeaderRef();

  return (
    <div
      ref={titleBarHeaderRef}
      className="@container/header-actions flex min-w-0 flex-1 items-center gap-2"
      data-active-project-name={activeProjectName}
      data-active-thread-title={activeThreadTitle}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
        <SidebarOpenTrigger className="size-7 shrink-0" />
        {activeProjectName && (
          // Shown where the header has room for it beside the title (28rem:
          // never on a phone, and not in a narrow window's title row). Hidden,
          // not unmounted: the crumb menu owns the open-favorite shortcut,
          // which should still work there.
          <div className="hidden min-w-0 shrink items-center gap-1.5 @md/header-actions:flex">
            {openInCwd !== null && projectCwd !== null ? (
              <ProjectCrumbMenu
                projectName={activeProjectName}
                isGeneralChat={isGeneralChat}
                environmentId={activeThreadEnvironmentId}
                projectCwd={projectCwd}
                cwd={openInCwd}
                checkoutBranch={checkoutBranch}
                canOpenInEditor={canOpenInEditor}
                keybindings={keybindings}
                availableEditors={availableEditors}
              />
            ) : (
              // General Chats carry the chat glyph wherever a project would
              // carry its icon.
              <span
                className="flex min-w-0 max-w-48 items-center gap-1.5 text-sm text-muted-foreground"
                title={activeProjectName}
              >
                <MessagesSquareIcon aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="min-w-0 truncate">{activeProjectName}</span>
              </span>
            )}
            <span aria-hidden="true" className="select-none text-muted-foreground/40">
              /
            </span>
          </div>
        )}
        {threadMenuRef ? (
          <h2 className="flex min-w-0 shrink">
            <ThreadTitleMenu threadRef={threadMenuRef} title={activeThreadTitle} />
          </h2>
        ) : (
          <h2
            className="min-w-0 shrink truncate text-sm font-medium text-foreground"
            title={activeThreadTitle}
          >
            {activeThreadTitle}
          </h2>
        )}
        {forkContext ? (
          <ForkedFromChip forkContext={forkContext} onOpen={onOpenForkSourceThread} />
        ) : null}
        {parentContext ? (
          <StartedByChip parent={parentContext} onOpen={onOpenParentThread} />
        ) : null}
        {isLeadChat && activeThreadRef !== null ? (
          <LeadChatChip threadRef={activeThreadRef} />
        ) : null}
        {outsideOrigin ? <OutsideOriginLabel origin={outsideOrigin} /> : null}
        {activeProjectName && (!isGitRepo || gitMissing) && sourceControlAvailable && (
          <TooltipWrapper
            tooltip={
              gitMissing
                ? "Git isn't installed. Chat works; source control, diffs, and branches need Git."
                : gitUntrusted
                  ? "Git won't open this repository because another account on this computer owns the folder. Chat works. The Source tab shows how to allow it."
                  : "This folder isn't a git repository. Chat works; source control, diffs, and refs need git. Run git init to enable them."
            }
          >
            <span className="shrink-0 cursor-default text-[11px] leading-none text-amber-700/90 dark:text-amber-400/90">
              No Git
            </span>
          </TooltipWrapper>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-1 @3xl/header-actions:gap-1.5">
        <ThreadActivityPopover
          taskProgress={taskProgress}
          backgroundRuns={backgroundRuns}
          threadRef={activeThreadRef}
          onToggleBackgroundRunTerminal={onToggleBackgroundRunTerminal}
          onStopBackgroundRun={onStopBackgroundRun}
          workflowRuns={workflowRuns}
          onOpenWorkflowRun={onOpenWorkflowRun}
          onStopWorkflowRun={onStopWorkflowRun}
          onViewProposedPlan={onViewProposedPlan}
          onImplementProposedPlan={onImplementProposedPlan}
          onDismissProposedPlan={onDismissProposedPlan}
        />
        {activeProjectScripts && (
          <ProjectScriptsControl
            scripts={activeProjectScripts}
            keybindings={keybindings}
            preferredScriptId={preferredScriptId}
            verificationPaused={verificationPaused}
            verificationRunning={verificationRunning}
            onRunVerification={onRunVerification}
            onToggleVerificationPaused={onToggleVerificationPaused}
            onRunScript={onRunProjectScript}
            onAddScript={onAddProjectScript}
            onUpdateScript={onUpdateProjectScript}
            onDeleteScript={onDeleteProjectScript}
            checksSetup={checksSetup}
            onSetChecks={onSetProjectChecks}
            worktreePorts={worktreePorts}
          />
        )}
        {onContinueInProject ? (
          <ContinueInProjectButton
            state={continueInProjectState}
            onContinueInProject={onContinueInProject}
          />
        ) : null}
        {fileBrowserAvailable ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  className={HEADER_ICON_BUTTON_CLASS}
                  onClick={() => {
                    openActiveFileViewer();
                  }}
                  aria-label={isGeneralChat ? "Browse chat files" : "Browse project files"}
                  variant="ghost"
                  size="icon-xs"
                  disabled={!terminalAvailable}
                >
                  <FolderOpenIcon className="size-3.5" />
                </Button>
              }
            />
            <TooltipPopup side="bottom">
              {!terminalAvailable
                ? "File viewer is unavailable until this thread has an active project."
                : isGeneralChat
                  ? "Browse chat files"
                  : "Browse project files"}
            </TooltipPopup>
          </Tooltip>
        ) : null}
        {hasLaunchers ? (
          <span
            aria-hidden="true"
            className="mx-0.5 h-4 w-px shrink-0 bg-border @max-xl/header-actions:hidden"
          />
        ) : null}
        {sourceControlAvailable && openInCwd !== null ? (
          <HeaderSourceChanges
            environmentId={activeThreadEnvironmentId}
            cwd={openInCwd}
            threadRef={activeThreadRef}
            workingTreeChanges={workingTreeChanges}
            remoteBehindCount={remoteBehindCount}
            onOpenSourceTab={onOpenSourceTab}
          />
        ) : null}
        {liveAgents ? (
          <HeaderAgentFaces
            liveAgents={liveAgents}
            providerInstanceId={agentProviderInstanceId}
            providerDriverKind={agentProviderDriverKind}
            onOpenAgents={onOpenAgentsTab}
          />
        ) : null}
        <div role="group" aria-label="Thread panels" className="flex shrink-0 items-center">
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  className={HEADER_TOGGLE_CLASS}
                  pressed={terminalOpen}
                  onPressedChange={onToggleTerminal}
                  aria-label="Toggle terminal drawer"
                  size="xs"
                  disabled={!terminalAvailable}
                >
                  <TerminalSquareIcon className="size-3.5" />
                </Toggle>
              }
            />
            <TooltipPopup side="bottom">
              {!terminalAvailable
                ? isGeneralChat
                  ? "Send a message first to create this chat's folder."
                  : "Terminal is unavailable until this thread has an active project."
                : terminalToggleShortcutLabel
                  ? `Toggle terminal drawer (${terminalToggleShortcutLabel})`
                  : "Toggle terminal drawer"}
            </TooltipPopup>
          </Tooltip>
          {browserAvailable ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Toggle
                    className={HEADER_TOGGLE_CLASS}
                    pressed={browserOpen}
                    onPressedChange={onToggleBrowser}
                    aria-label="Toggle browser preview"
                    size="xs"
                  >
                    <GlobeIcon className="size-3.5" />
                  </Toggle>
                }
              />
              <TooltipPopup side="bottom">Toggle browser preview</TooltipPopup>
            </Tooltip>
          ) : null}
          {/* One entry point for the whole rail: the tab row inside it picks
              between the turn's agents and the thread's changes. */}
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  className={HEADER_TOGGLE_CLASS}
                  pressed={railOpen}
                  onPressedChange={onToggleRail}
                  aria-label="Toggle panel"
                  size="xs"
                >
                  <PanelRightIcon className="size-3.5" />
                </Toggle>
              }
            />
            <TooltipPopup side="bottom">
              {railToggleShortcutLabel ? `Panel (${railToggleShortcutLabel})` : "Panel"}
            </TooltipPopup>
          </Tooltip>
        </div>
      </div>
    </div>
  );
});
