import { scopedProjectKey, scopeProjectRef, scopeThreadRef } from "@threadlines/client-runtime";
import type { EnvironmentId, ProjectId } from "@threadlines/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronDownIcon, MessagesSquareIcon } from "lucide-react";
import { type ReactNode, useCallback, useId, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";

import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { getThreadInFlightStatus, selectActiveAndRecentThreads } from "../lib/threadSort";
import { cn } from "../lib/utils";
import {
  selectProjectsAcrossEnvironments,
  selectSidebarThreadsAcrossEnvironments,
  useStore,
} from "../store";
import { buildThreadRouteParams } from "../threadRoutes";
import { ProjectFavicon } from "./ProjectFavicon";
import { ThreadEnvironmentBadge } from "./sidebar/InboxRows";
import { ThreadRowLeadingStatus } from "./ThreadStatusIndicators";
import { RelativeTimeLabel } from "./RelativeTimeLabel";

/**
 * A second list this screen keeps beside the recent threads (a project's
 * worktrees to pick up): its own count in the counts line, and a panel that
 * takes the rows' place while it is open. One of the two is open at a time.
 */
export interface RecentThreadsSideFold {
  readonly label: string;
  readonly testId: string;
  readonly panel: ReactNode;
}

interface RecentThreadsListProps {
  limit?: number;
  testId: string;
  className?: string;
  /**
   * Which side of the chat/project divide to list. Chats and project threads
   * are separate modes, so a draft in one never advertises the other.
   */
  scope?: "all" | "chats" | "projects";
  /**
   * Set, the list starts as one line with the counts, which opens the rows in
   * place. For a screen where popups open over this list: folded rows keep their
   * room, so nothing around them moves, but they can't be clicked by accident.
   * A new key starts folded again.
   */
  foldKey?: string;
  sideFold?: RecentThreadsSideFold | undefined;
}

export function RecentThreadsList({
  limit = 3,
  testId,
  className,
  scope = "all",
  foldKey,
  sideFold,
}: RecentThreadsListProps) {
  const foldable = foldKey !== undefined;
  // Which list is open, and for which key: a new key starts folded again.
  // Without a key the recent rows always show, and only the side list folds.
  const [opened, setOpened] = useState<{
    readonly key: string | undefined;
    readonly list: "recent" | "side";
  } | null>(null);
  const openList = opened !== null && opened.key === foldKey ? opened.list : null;
  const unfolded = foldable && openList === "recent";
  const sideOpen = sideFold !== undefined && openList === "side";
  const toggle = (list: "recent" | "side") =>
    setOpened(openList === list ? null : { key: foldKey, list });
  const rowsId = useId();
  const sidePanelId = useId();
  const navigate = useNavigate();
  const { orderedProjects } = useHandleNewThread();
  const threads = useStore(useShallow(selectSidebarThreadsAcrossEnvironments));
  const projects = useStore(useShallow(selectProjectsAcrossEnvironments));
  // Every linked computer has its own General Chats project; a chat on any of
  // them is a general chat.
  const generalChatProjectKeys = useMemo(
    () =>
      new Set(
        projects
          .filter((project) => project.kind === "general-chat")
          .map((project) => scopedProjectKey(scopeProjectRef(project.environmentId, project.id))),
      ),
    [projects],
  );
  const isGeneralChat = useCallback(
    (thread: { readonly environmentId: EnvironmentId; readonly projectId: ProjectId }) =>
      generalChatProjectKeys.has(
        scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
      ),
    [generalChatProjectKeys],
  );
  const recentThreads = useMemo(() => {
    // Scoped here, ordered there: which threads belong in this list is this
    // component's business, and putting the ones still working at the top is a
    // decision the shared selector owns. It drops archived and applies the
    // limit too, so neither is repeated here.
    return selectActiveAndRecentThreads(
      threads.filter((thread) => {
        if (scope === "chats") return isGeneralChat(thread);
        if (scope === "projects") return !isGeneralChat(thread);
        return true;
      }),
      limit,
    );
  }, [isGeneralChat, limit, scope, threads]);
  const projectByScopedKey = useMemo(
    () =>
      new Map(
        orderedProjects.map((project) => [
          scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
          project,
        ]),
      ),
    [orderedProjects],
  );

  if (recentThreads.length === 0 && sideFold === undefined) {
    return null;
  }

  const workingCount = recentThreads.filter(
    (thread) => getThreadInFlightStatus(thread) !== null,
  ).length;
  const recentCount = recentThreads.length - workingCount;

  const foldToggleClassName =
    "inline-flex cursor-pointer items-center gap-1 rounded-xs text-xs font-medium text-muted-foreground transition-colors focus-ring hover:text-foreground";
  const sideToggle =
    sideFold !== undefined ? (
      <button
        aria-controls={sidePanelId}
        aria-expanded={sideOpen}
        className={foldToggleClassName}
        data-testid={sideFold.testId}
        onClick={() => toggle("side")}
        type="button"
      >
        <span>{sideFold.label}</span>
        <ChevronDownIcon className={cn("size-3", sideOpen && "rotate-180")} />
      </button>
    ) : null;
  const hasRecentThreads = recentThreads.length > 0;

  return (
    <div className={className}>
      {foldable ? (
        <div className="mb-2 flex items-center justify-center gap-3">
          {hasRecentThreads ? (
            <button
              aria-controls={rowsId}
              aria-expanded={unfolded}
              className={foldToggleClassName}
              data-testid={`${testId}-fold`}
              onClick={() => toggle("recent")}
              type="button"
            >
              {workingCount > 0 ? (
                <span className="text-foreground">{workingCount} working</span>
              ) : null}
              {workingCount > 0 && recentCount > 0 ? <span aria-hidden="true">·</span> : null}
              {recentCount > 0 ? <span>{recentCount} recent</span> : null}
              <ChevronDownIcon className={cn("size-3", unfolded && "rotate-180")} />
            </button>
          ) : null}
          {sideToggle}
        </div>
      ) : (
        <>
          {sideToggle !== null ? (
            <div className="mb-2 flex justify-center">{sideToggle}</div>
          ) : null}
          {sideOpen ? (
            <div className="mb-6" id={sidePanelId}>
              {sideFold?.panel}
            </div>
          ) : null}
          {hasRecentThreads ? (
            <div className="mb-2 text-center text-xs font-medium text-muted-foreground">
              {scope === "chats" ? "Active and recent chats" : "Active and recent"}
            </div>
          ) : null}
        </>
      )}
      {foldable && sideOpen ? <div id={sidePanelId}>{sideFold?.panel}</div> : null}
      <div
        className={cn(
          "flex flex-col divide-y divide-border/50",
          foldable && !unfolded && "invisible",
          // The side list is in the rows' place while it is open.
          foldable && sideOpen && "hidden",
        )}
        id={rowsId}
      >
        {recentThreads.map((thread) => {
          const project = projectByScopedKey.get(
            scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)),
          );
          const isChat = isGeneralChat(thread);
          return (
            <button
              className="group flex w-full min-w-0 cursor-pointer items-center gap-2.5 px-3 py-2.5 text-left transition-colors hover:bg-muted focus-ring"
              data-testid={testId}
              key={`${thread.environmentId}:${thread.id}`}
              onClick={() => {
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(scopeThreadRef(thread.environmentId, thread.id)),
                });
              }}
              type="button"
            >
              <ThreadRowLeadingStatus thread={thread} />
              <span className="min-w-0 flex-1 truncate text-sm text-foreground/90">
                {thread.title}
              </span>
              {isChat && scope !== "chats" ? (
                <span className="flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <MessagesSquareIcon className="size-3 shrink-0" />
                  General
                </span>
              ) : project ? (
                <span className="flex max-w-28 shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <ProjectFavicon
                    cwd={project.cwd}
                    environmentId={project.environmentId}
                    name={project.name}
                  />
                  <span className="truncate">{project.name}</span>
                </span>
              ) : null}
              <ThreadEnvironmentBadge thread={thread} />
              <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                <RelativeTimeLabel
                  at={thread.latestUserMessageAt ?? thread.updatedAt ?? thread.createdAt}
                />
              </span>
            </button>
          );
        })}
      </div>
    </div>
  );
}
