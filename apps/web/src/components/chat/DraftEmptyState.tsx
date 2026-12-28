import {
  parseScopedProjectKey,
  scopedProjectKey,
  scopedThreadKey,
  scopeProjectRef,
} from "@threadlines/client-runtime";
import type { ScopedProjectRef } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import {
  ArrowUpIcon,
  ArrowLeftIcon,
  ChevronDownIcon,
  CloudIcon,
  CrownIcon,
  InfoIcon,
  MessagesSquareIcon,
  MonitorIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";

import {
  composerDraftHasUserContent,
  useComposerDraftStore,
  type ComposerThreadTarget,
} from "../../composerDraftStore";
import { useComputerProviders } from "../../environments/providerComputer";
import { isProviderReady } from "../settings/agentStatus";
import { usePrimaryEnvironmentId } from "../../environments/primary";
import { useSavedEnvironmentRegistryStore } from "../../environments/runtime";
import { useHandleNewThread } from "../../hooks/useHandleNewThread";
import { useSidebarProjectSnapshots } from "../../hooks/useSidebarProjectSnapshots";
import { useWorktreePickup } from "../../hooks/useWorktreePickup";
import { startNewGeneralChatThread } from "../../lib/chatThreadActions";
import { resolveGeneralChatsProjectRef } from "../../lib/generalChats";
import { useGitStatus } from "../../lib/gitStatusState";
import {
  orderSnapshotsByProjectRefs,
  type SidebarProjectSnapshot,
} from "../../sidebarProjectGrouping";
import {
  selectGeneralChatsProjectAcrossEnvironments,
  selectProjectByRef,
  selectProjectsAcrossEnvironments,
  selectIsFirstChat,
  useStore,
} from "../../store";
import { projectLeadRef } from "../../leadChat";
import { cn } from "../../lib/utils";
import { ProjectFavicon } from "../ProjectFavicon";
import { useWorktreePickupStore } from "../../worktreePickup";
import {
  type WorktreePickupActions,
  WorktreePickupOffer,
  WorktreePickupRows,
} from "./WorktreePickup";
import { OpenSourceSupportLinks } from "../OpenSourceSupportLinks";
import { riseDelay, ThreadlinesFigure } from "../ThreadlinesFigure";
import { ProjectThreadMap, THREAD_MAP_GUTTER_X, useOpenThreadKey } from "./ProjectThreadMap";
import { THREAD_MAP_MIN_DRAWN_WIDTH } from "./ProjectThreadMap.logic";
import { WorkspaceMap } from "./WorkspaceMap";
import { DraftLiveLine } from "./DraftLiveLine";
import { PickUp, WhatChangedPrompt } from "./PickUp";
import { recordFirstChatStep, starterPrompts, useIsEmptyProject } from "./firstChat";
import {
  useDraftScreenNoticeLifetime,
  useDraftScreenNoticeStore,
  useHomeDraftSurface,
} from "./draftSurface";
import { TooltipWrapper } from "../ui/tooltip";
import { Button } from "../ui/button";
import {
  MENU_PICK_ITEM_CLASS_NAME,
  MENU_PICK_ITEM_SELECTED_CLASS_NAME,
  MenuGroup,
  MenuItem,
} from "../ui/menu";
import { ProjectPickerMenu } from "../ProjectPickerMenu";
import { InlinePickerTrigger } from "../ui/inline-picker";

/** The worktree pickup a draft's screen offers; null for a general chat. */
export type DraftWorktreePickup = WorktreePickupActions;

export interface DraftEmptyStateProps {
  currentProjectRef: ScopedProjectRef | null;
  currentProjectName: string | null;
  isGeneralChat: boolean;
  composerTarget: ComposerThreadTarget;
  onStarter: (prompt: string) => void;
  worktreePickup: DraftWorktreePickup | null;
}

/** The narrow layout's text indent, clear of the gutter line (see THREAD_MAP_GUTTER_X). */
const NARROW_INDENT_CLASS = "group-data-[draft-narrow]/draft:ps-5";
/** The first messages to click, between the question and the composer. */
const STARTER_ROW_CLASS = cn("mt-3 flex flex-wrap gap-2", NARROW_INDENT_CLASS);
const DRAFT_GUTTERS_CLASS =
  "page-gutters [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)]";
const SCROLL_FADE_PX = 20;

function syncDraftScrollFade(scroller: HTMLElement) {
  const topFade = Math.min(SCROLL_FADE_PX, Math.max(0, Math.round(scroller.scrollTop)));
  const remaining = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  const bottomFade = Math.min(SCROLL_FADE_PX, Math.max(0, Math.round(remaining)));
  if (topFade === 0 && bottomFade === 0) {
    scroller.style.maskImage = "";
    scroller.style.webkitMaskImage = "";
    return;
  }
  const topStop = topFade > 0 ? `transparent, black ${topFade}px` : "black 0px";
  const bottomStop =
    bottomFade > 0 ? `black calc(100% - ${bottomFade}px), transparent` : "black 100%";
  const mask = `linear-gradient(to bottom, ${topStop}, ${bottomStop})`;
  scroller.style.maskImage = mask;
  scroller.style.webkitMaskImage = mask;
}

/**
 * The new-thread screen: the map is the page. The composer is the chat view's
 * own, docked where a thread's composer sits, so sending changes nothing about
 * it: the map leaves and the thread starts above it.
 *
 * Two zoom levels share it. The project zoom (a draft's route) maps one
 * project, or general chats. Home maps every project, one line each, with the
 * composer aimed at one of them (DraftSurfaceContext).
 *
 * Top to bottom: a scrolling pane holding the way between the zooms, a notice
 * when the user did not choose to be here, a cushion, the map, and the
 * repository links; then, pinned directly above the composer so the selected
 * project is always visible without scrolling, the question and any starter
 * prompts. On a phone the top cushion grows, so the rows and links sit low, in
 * reach of a thumb.
 */
export function DraftEmptyState({
  currentProjectRef,
  currentProjectName,
  isGeneralChat,
  composerTarget,
  onStarter,
  worktreePickup,
}: DraftEmptyStateProps) {
  const home = useHomeDraftSurface();
  const navigate = useNavigate();
  const { handleNewThread, orderedProjects } = useHandleNewThread();
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const generalChatsProject = useStore((state) =>
    selectGeneralChatsProjectAcrossEnvironments(state, primaryEnvironmentId),
  );
  const generalChatsRef = useMemo(
    () =>
      resolveGeneralChatsProjectRef({
        generalChatsProject,
        activeEnvironmentId,
        primaryEnvironmentId,
      }),
    [activeEnvironmentId, generalChatsProject, primaryEnvironmentId],
  );
  const currentProjectKey = currentProjectRef ? scopedProjectKey(currentProjectRef) : null;
  const targetName = isGeneralChat ? "general chat" : (currentProjectName ?? "this project");
  // Show the selected project's icon in the question so the active project is
  // recognizable at a glance, not just by reading the name.
  const currentProject = useMemo(
    () =>
      currentProjectKey === null
        ? null
        : (orderedProjects.find(
            (project) =>
              scopedProjectKey(scopeProjectRef(project.environmentId, project.id)) ===
              currentProjectKey,
          ) ?? null),
    [currentProjectKey, orderedProjects],
  );
  // The menu lists projects, not checkouts: a repo cloned on this machine and
  // on a remote one is one entry here, exactly as it is in the sidebar. Which
  // machine a thread runs on is the Run on selector's question, not this one's.
  const projectSnapshots = useSidebarProjectSnapshots();
  // "Where does this project live?" only exists once a second machine does.
  const hasRemoteMachines = useSavedEnvironmentRegistryStore(
    (state) => Object.keys(state.byId).length > 0,
  );
  const menuSnapshots = useMemo(
    () =>
      orderSnapshotsByProjectRefs({
        snapshots: projectSnapshots,
        orderedProjectRefs: orderedProjects.map((project) =>
          scopeProjectRef(project.environmentId, project.id),
        ),
      }),
    [orderedProjects, projectSnapshots],
  );
  // One project has nowhere to zoom out to.
  const showAllProjects = home === null && menuSnapshots.length > 1;

  // The map draws one logical project, every checkout of it: the same grouping
  // the menu above and the sidebar use. A project the sidebar does not know
  // (still loading, or gone) has nothing to draw, and an empty map would read
  // as "no threads yet", so it gets the plain figure instead.
  const mapProjectRefs = useMemo(
    () =>
      currentProjectKey === null || isGeneralChat
        ? null
        : (projectSnapshots.find((snapshot) =>
            snapshot.memberProjectRefs.some(
              (memberRef) => scopedProjectKey(memberRef) === currentProjectKey,
            ),
          )?.memberProjectRefs ?? null),
    [currentProjectKey, isGeneralChat, projectSnapshots],
  );
  // Every linked computer has its own General Chats project; a chat on any of
  // them is a general chat.
  const generalChatProjectRefs = useStore(
    useShallow((state) =>
      selectProjectsAcrossEnvironments(state)
        .filter((project) => project.kind === "general-chat")
        .map((project) => scopedProjectKey(scopeProjectRef(project.environmentId, project.id))),
    ),
  );
  const chatMapRefs = useMemo(
    () =>
      generalChatProjectRefs.flatMap((key) => {
        const ref = parseScopedProjectKey(key);
        return ref === null ? [] : [ref];
      }),
    [generalChatProjectRefs],
  );

  const rootRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollContentRef = useRef<HTMLDivElement>(null);
  const mapColumnRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const root = rootRef.current;
    const scroller = scrollRef.current;
    const content = scrollContentRef.current;
    const mapColumn = mapColumnRef.current;
    if (!root || !scroller || !content || !mapColumn) return;
    let frame = 0;
    const sync = () => {
      frame = 0;
      syncDraftScrollFade(scroller);
      // Match ProjectThreadMap / WorkspaceMap's narrow breakpoint against the
      // map column's actual width (inside any scrollbar), so the pinned footer
      // never drops its gutter indent while the map stays in rows layout.
      const narrow = mapColumn.getBoundingClientRect().width < THREAD_MAP_MIN_DRAWN_WIDTH;
      root.toggleAttribute("data-draft-narrow", narrow);
    };
    const schedule = () => {
      if (frame !== 0) return;
      frame = requestAnimationFrame(sync);
    };
    sync();
    scroller.addEventListener("scroll", schedule, { passive: true });
    const resizes = new ResizeObserver(schedule);
    resizes.observe(scroller);
    resizes.observe(content);
    resizes.observe(mapColumn);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule);
      resizes.disconnect();
    };
  }, []);

  const notice = useDraftScreenNoticeStore((state) => state.notice);
  const dismissNotice = useDraftScreenNoticeStore((state) => state.dismiss);
  const shownNotice =
    notice === null
      ? null
      : notice.target.kind === "home"
        ? home !== null
          ? notice
          : null
        : home === null &&
            (notice.target.projectKey === currentProjectKey ||
              (mapProjectRefs ?? []).some(
                (memberRef) =>
                  notice.target.kind === "project" &&
                  scopedProjectKey(memberRef) === notice.target.projectKey,
              ))
          ? notice
          : null;
  useDraftScreenNoticeLifetime(shownNotice?.id ?? null);

  const pickProject = (projectRef: ScopedProjectRef) => {
    if (home) {
      home.onPickProject(projectRef);
      return;
    }
    void handleNewThread(projectRef);
  };

  const map =
    home !== null ? (
      <WorkspaceMap targetProjectKey={currentProjectKey} />
    ) : isGeneralChat ? (
      <ProjectThreadMap isGeneralChat mainLabel="general chats" memberProjectRefs={chatMapRefs} />
    ) : mapProjectRefs && currentProject ? (
      <ProjectMainLineMap memberProjectRefs={mapProjectRefs} project={currentProject} />
    ) : (
      <ThreadlinesFigure />
    );

  return (
    <div
      ref={rootRef}
      className="group/draft relative flex h-full min-h-0 w-full flex-1 flex-col self-stretch"
      // Marks the new-thread screen for the theme backdrop (backdropZones.ts):
      // nothing to read yet, so the art shows around this screen's text.
      data-draft-stacked=""
      data-draft-surface={home !== null ? "home" : isGeneralChat ? "chat" : "project"}
    >
      <DraftLiveLine screenRef={rootRef} />
      <div
        ref={scrollRef}
        className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto overscroll-y-contain"
        data-draft-scroll=""
      >
        <div ref={scrollContentRef} className={cn("flex min-h-full flex-col", DRAFT_GUTTERS_CLASS)}>
          <div ref={mapColumnRef} className="mx-auto flex w-full max-w-4xl flex-1 flex-col pt-4">
            <div
              className={cn(
                "no-thread-rise flex min-h-8 items-center gap-3 select-none",
                NARROW_INDENT_CLASS,
              )}
              style={riseDelay("0s")}
            >
              {home !== null ? (
                <p className="flex items-baseline gap-2 text-sm">
                  <span className="font-medium text-foreground">All projects</span>
                  <span className="text-muted-foreground">the past 7 days</span>
                </p>
              ) : showAllProjects ? (
                <Button
                  className="-ms-2.5 text-muted-foreground hover:text-foreground"
                  data-testid="draft-all-projects"
                  onClick={() => void navigate({ to: "/" })}
                  size="sm"
                  variant="ghost"
                >
                  <ArrowLeftIcon />
                  All projects
                </Button>
              ) : null}
              {home === null && !isGeneralChat && currentProjectRef ? (
                <DraftTopRowLinks
                  projectRefs={mapProjectRefs ?? [currentProjectRef]}
                  worktreePickup={worktreePickup}
                />
              ) : null}
            </div>
            {shownNotice ? (
              <div
                className={cn(
                  "mt-2 flex items-start gap-2 text-sm text-muted-foreground",
                  NARROW_INDENT_CLASS,
                )}
                data-testid="draft-screen-notice"
                role="status"
              >
                <InfoIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
                <span className="min-w-0">{shownNotice.text}</span>
                <button
                  aria-label="Dismiss"
                  className="-mt-0.5 inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-md text-muted-foreground transition-colors hover:text-foreground focus-ring"
                  onClick={() => dismissNotice(shownNotice.id)}
                  type="button"
                >
                  <XIcon className="size-3.5" />
                </button>
              </div>
            ) : null}
            {/* The top cushion: grows most on a phone, so what follows sits low. */}
            <div
              aria-hidden="true"
              className="min-h-6 flex-1 group-data-[draft-narrow]/draft:flex-[3]"
            />
            {home === null && !isGeneralChat ? (
              <WorktreePickupSlot worktreePickup={worktreePickup} />
            ) : null}
            {home !== null ? <PickUp project={isGeneralChat ? null : currentProject} /> : null}
            {map}
            {/* Where the gutter line starts when nothing above draws one (Home's rows on a phone). */}
            {home !== null ? (
              <span
                aria-hidden="true"
                // Offset so the line starts below the rows' counts, not through them.
                className="relative top-7 hidden size-0 group-data-[draft-narrow]/draft:block"
                data-draft-map-gutter=""
                style={{ marginLeft: THREAD_MAP_GUTTER_X }}
              />
            ) : null}
            <OpenSourceSupportLinks
              className={cn(
                "mt-8 justify-center group-data-[draft-narrow]/draft:mt-6 group-data-[draft-narrow]/draft:flex-nowrap group-data-[draft-narrow]/draft:justify-start group-data-[draft-narrow]/draft:gap-x-1 group-data-[draft-narrow]/draft:[&_:is(a,button)]:px-1 group-data-[draft-narrow]/draft:[&_:is(a,button)]:whitespace-nowrap",
                NARROW_INDENT_CLASS,
              )}
              delay="0.5s"
            />
            <div
              aria-hidden="true"
              className="min-h-4 flex-1 group-data-[draft-narrow]/draft:min-h-3 group-data-[draft-narrow]/draft:flex-none"
            />
          </div>
        </div>
      </div>
      <div className={cn("shrink-0", DRAFT_GUTTERS_CLASS)}>
        <div className="mx-auto w-full max-w-4xl pt-2 pb-3">
          <h2
            className={cn(
              "no-thread-rise max-w-full text-xl tracking-tight text-foreground",
              NARROW_INDENT_CLASS,
            )}
            style={riseDelay("0.16s")}
          >
            What's next in{" "}
            <ProjectPickerMenu
              align="start"
              label={home !== null ? "Aim at a project" : "Switch project"}
              trigger={
                <InlinePickerTrigger>
                  {isGeneralChat ? (
                    <MessagesSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : currentProject ? (
                    <ProjectFavicon
                      cwd={currentProject.cwd}
                      environmentId={currentProject.environmentId}
                      name={currentProjectName ?? currentProject.name}
                    />
                  ) : null}
                  <span className="min-w-0 truncate">{targetName}</span>
                </InlinePickerTrigger>
              }
              header={
                generalChatsRef ? (
                  <MenuGroup>
                    <MenuItem
                      className={cn(
                        MENU_PICK_ITEM_CLASS_NAME,
                        isGeneralChat && MENU_PICK_ITEM_SELECTED_CLASS_NAME,
                      )}
                      onClick={() => {
                        void startNewGeneralChatThread(handleNewThread, generalChatsRef);
                      }}
                    >
                      <MessagesSquareIcon className="size-3.5 shrink-0 text-muted-foreground" />
                      <span className="flex-1">General chat</span>
                    </MenuItem>
                  </MenuGroup>
                ) : undefined
              }
              rows={menuSnapshots.map((snapshot) => ({
                key: snapshot.projectKey,
                name: snapshot.displayName,
                cwd: snapshot.cwd,
                environmentId: snapshot.environmentId,
                orderKeys: snapshot.memberProjects.map((member) => member.physicalProjectKey),
                cwds: snapshot.memberProjects.map((member) => member.cwd),
                selected:
                  currentProjectKey !== null &&
                  snapshot.memberProjectRefs.some(
                    (memberRef) => scopedProjectKey(memberRef) === currentProjectKey,
                  ),
                trailing: hasRemoteMachines ? <ProjectPlaceGlyphs snapshot={snapshot} /> : null,
              }))}
              onPick={(row) => {
                const snapshot = menuSnapshots.find(
                  (candidate) => candidate.projectKey === row.key,
                );
                if (snapshot) {
                  pickProject(scopeProjectRef(snapshot.environmentId, snapshot.id));
                }
              }}
            />
            ?
          </h2>
          <StarterPrompts
            currentProjectRef={currentProjectRef}
            composerTarget={composerTarget}
            onStarter={onStarter}
            isGeneralChat={isGeneralChat}
          />
          {home !== null ? (
            <WhatChangedPrompt
              project={isGeneralChat ? null : currentProject}
              composerTarget={composerTarget}
              className={STARTER_ROW_CLASS}
              onStarter={onStarter}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}

function StarterPrompts({
  currentProjectRef,
  composerTarget,
  onStarter,
  isGeneralChat,
}: Pick<
  DraftEmptyStateProps,
  "currentProjectRef" | "composerTarget" | "onStarter" | "isGeneralChat"
>) {
  const environmentId = currentProjectRef?.environmentId ?? null;
  const providers = useComputerProviders(environmentId);
  const isFirstChat = useStore((state) => selectIsFirstChat(state, environmentId));
  const hasContent = useComposerDraftStore((state) =>
    composerDraftHasUserContent(state.getComposerDraft(composerTarget)),
  );
  const isOffered =
    environmentId !== null && isFirstChat && !hasContent && providers.some(isProviderReady);
  const projectCwd = useStore((state) =>
    isOffered && !isGeneralChat
      ? (selectProjectByRef(state, currentProjectRef)?.cwd ?? null)
      : null,
  );
  const status = useGitStatus({ environmentId, cwd: projectCwd, localOnly: true });
  const isEmpty = useIsEmptyProject(environmentId, projectCwd);
  if (!isOffered) return null;
  return (
    <div className={STARTER_ROW_CLASS} data-testid="starter-prompts">
      {starterPrompts(isGeneralChat, status.data?.isRepo !== false, isEmpty).map(({ id, text }) => (
        <Button
          key={id}
          size="sm"
          variant="outline"
          onClick={() => {
            recordFirstChatStep(environmentId, {
              kind: "first_chat_suggestion_clicked",
              suggestion: id,
            });
            onStarter(text);
          }}
        >
          {text}
          <ArrowUpIcon aria-hidden />
        </Button>
      ))}
    </div>
  );
}

/**
 * The project map, with its main line named for the branch the checkout is on
 * when that is the repository's default; otherwise just "main line".
 */
function ProjectMainLineMap({
  memberProjectRefs,
  project,
}: {
  memberProjectRefs: readonly ScopedProjectRef[];
  project: { readonly environmentId: ScopedProjectRef["environmentId"]; readonly cwd: string };
}) {
  const status = useGitStatus({ environmentId: project.environmentId, cwd: project.cwd });
  const mainLabel =
    status.data?.isDefaultRef === true && status.data.refName ? status.data.refName : "main line";
  return <ProjectThreadMap mainLabel={mainLabel} memberProjectRefs={memberProjectRefs} />;
}

/**
 * The top row's right side on a project: its lead chat, when it has one, and
 * the fold for worktrees made outside Threadlines once their offer is closed.
 */
function DraftTopRowLinks({
  projectRefs,
  worktreePickup,
}: {
  projectRefs: readonly ScopedProjectRef[];
  worktreePickup: DraftWorktreePickup | null;
}) {
  const openThreadKey = useOpenThreadKey();
  const leadThreadKey = useStore((state) => {
    for (const projectRef of projectRefs) {
      const project = selectProjectByRef(state, projectRef);
      const leadRef = project === undefined ? null : projectLeadRef(state, project);
      if (leadRef !== null) return scopedThreadKey(leadRef);
    }
    return null;
  });
  const fold = useWorktreePickupFold(worktreePickup);
  const linkClassName =
    "inline-flex min-h-8 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs text-muted-foreground transition-colors select-none hover:text-foreground focus-ring";
  return (
    <div className="ms-auto flex items-center gap-2">
      {fold.available ? (
        <button
          aria-expanded={fold.open}
          className={linkClassName}
          data-testid="worktree-pickup-fold"
          onClick={fold.toggle}
          type="button"
        >
          {fold.label}
          <ChevronDownIcon aria-hidden="true" className={cn("size-3", fold.open && "rotate-180")} />
        </button>
      ) : null}
      {leadThreadKey !== null ? (
        <button
          className={linkClassName}
          data-testid="project-thread-map-lead"
          onClick={() => openThreadKey(leadThreadKey)}
          type="button"
        >
          <CrownIcon aria-hidden="true" className="size-3" />
          Lead chat
        </button>
      ) : null}
    </div>
  );
}

/** Which project's worktree list is unfolded, shared by the fold and its panel. */
const useWorktreeFoldStore = create<{
  readonly openByProject: Readonly<Record<string, boolean>>;
  readonly toggle: (projectKey: string) => void;
}>((set) => ({
  openByProject: {},
  toggle: (projectKey) =>
    set((state) => ({
      openByProject: { ...state.openByProject, [projectKey]: !state.openByProject[projectKey] },
    })),
}));

function useWorktreePickupFold(worktreePickup: DraftWorktreePickup | null) {
  const pickup = useWorktreePickup({
    projectRef: worktreePickup?.projectRef ?? null,
    projectCwd: worktreePickup?.projectCwd ?? null,
  });
  const { projectKey, candidates } = pickup;
  const unfolded = useWorktreeFoldStore(
    (state) => projectKey !== null && state.openByProject[projectKey] === true,
  );
  const toggleProject = useWorktreeFoldStore((state) => state.toggle);
  const hasWorktrees = worktreePickup !== null && projectKey !== null && candidates.length > 0;
  const available = hasWorktrees && !pickup.offered && !pickup.hidden;
  return {
    pickup,
    available,
    open: available && unfolded,
    label: `${candidates.length} ${candidates.length === 1 ? "worktree" : "worktrees"}`,
    toggle: () => {
      if (projectKey !== null) toggleProject(projectKey);
    },
  };
}

/**
 * The project's worktrees to pick up, above the map: the offer while it
 * stands, then the rows while the top row's fold is open.
 */
function WorktreePickupSlot({ worktreePickup }: { worktreePickup: DraftWorktreePickup | null }) {
  const fold = useWorktreePickupFold(worktreePickup);
  const { pickup } = fold;
  const { projectKey, candidates, loaded } = pickup;
  const offer = useWorktreePickupStore((state) => state.offer);
  const closeOffer = useWorktreePickupStore((state) => state.closeOffer);
  const hide = useWorktreePickupStore((state) => state.hide);
  const panelId = useId();
  // An offer with nothing in it is over: a repository added without worktrees
  // must not lay the list out months later, when it gets its first.
  const offerIsEmpty = pickup.offered && loaded && candidates.length === 0;
  useEffect(() => {
    if (offerIsEmpty && projectKey !== null) {
      closeOffer(projectKey);
    }
  }, [closeOffer, offerIsEmpty, projectKey]);

  if (worktreePickup === null || projectKey === null || candidates.length === 0) return null;
  if (pickup.offered) {
    return (
      <WorktreePickupOffer
        actions={worktreePickup}
        className="no-thread-rise mb-8 w-full [--no-thread-delay:0.2s]"
        onClose={() => closeOffer(projectKey)}
      />
    );
  }
  if (!fold.open) return null;
  return (
    <div className="mb-8 w-full" id={panelId}>
      <WorktreePickupRows
        actions={worktreePickup}
        onHide={() => {
          hide(projectKey);
          fold.toggle();
        }}
        onOffer={() => offer(projectKey)}
      />
    </div>
  );
}

/**
 * Where a project lives, in the glyph vocabulary the rest of the app speaks:
 * monitor for this device, cloud for another machine, both for a repo on
 * both, and a count when it spans several remotes. Glyphs instead of the
 * machine's name, which truncated to nothing at a menu row's width; hover
 * still spells it out. Drawn only while a remote machine is connected.
 */
function ProjectPlaceGlyphs({ snapshot }: { snapshot: SidebarProjectSnapshot }) {
  const remoteNames = snapshot.remoteEnvironmentLabels.join(", ");
  const remoteCount = snapshot.remoteEnvironmentLabels.length;
  const hasLocal = snapshot.environmentPresence !== "remote-only";
  const hasRemote = snapshot.environmentPresence !== "local-only";
  return (
    // Instant tooltip: the glyphs are the only thing naming the machines, so a
    // hover dwell reads as unlabelled.
    <TooltipWrapper
      delay={0}
      side="right"
      tooltip={
        hasLocal && hasRemote
          ? `On this device and ${remoteNames}`
          : hasRemote
            ? `On ${remoteNames}`
            : "On this device"
      }
    >
      <span className="inline-flex shrink-0 items-center gap-0.5">
        {hasLocal ? <MonitorIcon className="size-3 text-muted-foreground opacity-60" /> : null}
        {hasRemote ? <CloudIcon className="size-3 text-muted-foreground opacity-60" /> : null}
        {remoteCount > 1 ? (
          <span className="font-mono text-[10px] leading-none text-muted-foreground">
            {remoteCount}
          </span>
        ) : null}
      </span>
    </TooltipWrapper>
  );
}
