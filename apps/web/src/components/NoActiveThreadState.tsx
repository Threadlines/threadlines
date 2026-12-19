import { FolderPlusIcon, MessagesSquareIcon, SearchIcon, SquarePenIcon } from "lucide-react";
import { useMemo } from "react";

import { useCommandPaletteStore } from "../commandPaletteStore";
import { usePrimaryEnvironmentId } from "../environments/primary";
import { useHandleNewThread } from "../hooks/useHandleNewThread";
import { startNewGeneralChatThread, startNewThreadFromContext } from "../lib/chatThreadActions";
import { resolveGeneralChatsProjectRef } from "../lib/generalChats";
import { selectGeneralChatsProjectAcrossEnvironments, useStore } from "../store";
import { openAddProject } from "./addProject/addProjectStore";
import { OpenSourceSupportLinks } from "./OpenSourceSupportLinks";
import { PageTitlebar } from "./PageTitlebar";
import { riseDelay, ThreadlinesFigure } from "./ThreadlinesFigure";
import { Button } from "./ui/button";
import { SidebarInset } from "./ui/sidebar";
import { GraphNodeHalo } from "./ui/threadline";

/** Home with no project yet: the first run, a page of its own. */
export function NoActiveThreadState() {
  return (
    <SidebarInset className="h-full min-h-0 overflow-hidden overscroll-y-none bg-background text-foreground desktop:h-auto">
      <NoActiveThreadBody />
    </SidebarInset>
  );
}

/**
 * The page under the sidebar when no thread is open: the first run while
 * there is no project, else a way back into work. Without its own
 * SidebarInset, so a chat view that lost its thread can show it inside its
 * own (one `main`, not two).
 */
export function NoActiveThreadBody() {
  const hasProject = useHandleNewThread().defaultProjectRef !== null;
  return (
    <div
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background"
      // Marks the empty home for the theme backdrop (backdropZones.ts).
      data-empty-home=""
    >
      <PageTitlebar label={hasProject ? "Home" : "Threadlines"} />
      {hasProject ? <NoOpenThread /> : <FirstRun />}
    </div>
  );
}

function useGeneralChatsRef() {
  const activeEnvironmentId = useStore((state) => state.activeEnvironmentId);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const generalChatsProject = useStore((state) =>
    selectGeneralChatsProjectAcrossEnvironments(state, primaryEnvironmentId),
  );
  return useMemo(
    () =>
      resolveGeneralChatsProjectRef({
        generalChatsProject,
        activeEnvironmentId,
        primaryEnvironmentId,
      }),
    [activeEnvironmentId, generalChatsProject, primaryEnvironmentId],
  );
}

/**
 * The first run, "two branches": a trunk with the next thread's live branch
 * leading to Add a project, and a quieter branch to a general chat. On a
 * phone the trunk runs down the left and everything sits low, in reach of a
 * thumb.
 */
function FirstRun() {
  const { handleNewThread } = useHandleNewThread();
  const generalChatsRef = useGeneralChatsRef();
  const startGeneralChat = generalChatsRef
    ? () => void startNewGeneralChatThread(handleNewThread, generalChatsRef)
    : null;
  const addProject = (event: React.MouseEvent<HTMLButtonElement>) =>
    openAddProject({ returnFocus: event.currentTarget });

  return (
    <div className="@container flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="page-gutters mx-auto flex w-full max-w-4xl flex-1 flex-col pt-4 pb-3 [--side-gutter:--spacing(3)] sm:[--side-gutter:--spacing(5)]">
        <p
          className="no-thread-rise flex min-h-8 items-center ps-2 text-sm font-medium text-foreground select-none @max-[32.5rem]:hidden"
          style={riseDelay("0s")}
        >
          No projects yet
        </p>
        <div aria-hidden="true" className="min-h-6 flex-1 @max-[32.5rem]:flex-[1.15]" />
        <div
          className="no-thread-rise ps-2 @max-[32.5rem]:ps-14 @max-[32.5rem]:pe-4"
          style={riseDelay("0.1s")}
        >
          <h2 className="text-xl font-semibold tracking-tight text-foreground">
            Start your first thread
          </h2>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Add a project folder and agents work in its repository.
          </p>
        </div>

        {/* Wide: branches off a trunk, to the right of the heading's column. */}
        <div className="relative mt-[18px] h-[184px] @max-[32.5rem]:hidden">
          <span
            aria-hidden="true"
            className="no-thread-rise absolute inset-x-2 top-6 h-px bg-linear-to-r from-transparent via-muted-foreground/45 via-12% to-transparent"
            style={riseDelay("0.05s")}
          />
          <svg
            aria-hidden="true"
            className="absolute top-0 left-0 overflow-visible"
            fill="none"
            height="184"
            width="260"
          >
            <defs>
              <linearGradient
                gradientUnits="userSpaceOnUse"
                id="first-run-live"
                x1="120"
                x2="246"
                y1="0"
                y2="0"
              >
                <stop offset="0" stopColor="var(--muted-foreground)" stopOpacity="0.4" />
                <stop offset="1" stopColor="var(--primary-graph)" stopOpacity="0.85" />
              </linearGradient>
            </defs>
            <g strokeLinecap="round" strokeWidth="1.4">
              <path
                className="no-thread-line"
                d="M 120 24 C 144 24 144 78 168 78 L 244 78"
                pathLength={1}
                stroke="url(#first-run-live)"
                style={{ animationDelay: "0.35s" }}
              />
              {startGeneralChat ? (
                <path
                  className="no-thread-line"
                  d="M 94 24 C 124 24 124 136 154 136 L 244 136"
                  pathLength={1}
                  stroke="var(--muted-foreground)"
                  strokeOpacity="0.32"
                  style={{ animationDelay: "0.5s" }}
                />
              ) : null}
            </g>
            {startGeneralChat ? (
              <circle cx="94" cy="24" fill="var(--muted-foreground)" opacity="0.45" r="2.2" />
            ) : null}
            <circle cx="120" cy="24" fill="var(--muted-foreground)" opacity="0.58" r="2.6" />
            <circle cx="248" cy="78" fill="var(--primary-graph)" r="3.2" />
            {startGeneralChat ? (
              <circle cx="248" cy="136" fill="var(--muted-foreground)" opacity="0.55" r="2.6" />
            ) : null}
          </svg>
          <GraphNodeHalo animation="no-thread-halo" cx={248} cy={78} r={5} />
          <div
            className="no-thread-rise absolute top-[62px] left-[266px]"
            style={riseDelay("0.45s")}
          >
            <Button data-testid="no-thread-add-project-button" onClick={addProject}>
              <FolderPlusIcon />
              Add a project
            </Button>
          </div>
          {startGeneralChat ? (
            <div
              className="no-thread-rise absolute top-[120px] left-[260px]"
              style={riseDelay("0.55s")}
            >
              <Button
                className="text-muted-foreground hover:text-foreground"
                data-testid="no-thread-new-general-chat-button"
                onClick={startGeneralChat}
                variant="ghost"
              >
                <MessagesSquareIcon />
                Start a general chat
              </Button>
            </div>
          ) : null}
        </div>

        {/* Narrow: the trunk down the left gutter, a branch to each action. */}
        <div className="relative hidden flex-col items-start gap-2.5 ps-16 pt-6 @max-[32.5rem]:flex">
          <svg
            aria-hidden="true"
            className="pointer-events-none absolute top-0 left-0 overflow-visible"
            fill="none"
            height="1"
            width="1"
          >
            <defs>
              <linearGradient
                gradientUnits="userSpaceOnUse"
                id="first-run-gutter"
                x1="0"
                x2="0"
                y1="-168"
                y2="42"
              >
                <stop offset="0" stopColor="var(--muted-foreground)" stopOpacity="0" />
                <stop offset="0.45" stopColor="var(--muted-foreground)" stopOpacity="0.45" />
                <stop offset="1" stopColor="var(--primary-graph)" stopOpacity="0.85" />
              </linearGradient>
            </defs>
            <path
              d="M 22 -168 L 22 20 C 22 34 30 42 42 42 L 48 42"
              stroke="url(#first-run-gutter)"
              strokeLinecap="round"
              strokeWidth="1.4"
            />
            <circle cx="52" cy="42" fill="var(--primary-graph)" r="3.2" />
            {startGeneralChat ? (
              <>
                <path
                  d="M 22 16 L 22 72 C 22 85 30 92 42 92 L 48 92"
                  stroke="var(--muted-foreground)"
                  strokeLinecap="round"
                  strokeOpacity="0.34"
                  strokeWidth="1.4"
                />
                <circle cx="52" cy="92" fill="var(--muted-foreground)" opacity="0.55" r="2.6" />
              </>
            ) : null}
          </svg>
          <GraphNodeHalo animation="no-thread-halo" cx={52} cy={42} r={5} />
          <Button
            className="no-thread-rise"
            data-testid="no-thread-add-project-button-narrow"
            onClick={addProject}
            style={riseDelay("0.35s")}
          >
            <FolderPlusIcon />
            Add a project
          </Button>
          {startGeneralChat ? (
            <Button
              className="no-thread-rise -ms-2 min-h-11 text-muted-foreground hover:text-foreground"
              data-testid="no-thread-new-general-chat-button-narrow"
              onClick={startGeneralChat}
              style={riseDelay("0.45s")}
              variant="ghost"
            >
              <MessagesSquareIcon />
              Start a general chat
            </Button>
          ) : null}
        </div>

        <div aria-hidden="true" className="min-h-6 flex-1 @max-[32.5rem]:flex-[0.85]" />
        <OpenSourceSupportLinks
          className="mt-0 justify-center @max-[32.5rem]:flex-nowrap @max-[32.5rem]:gap-x-1 @max-[32.5rem]:[&_:is(a,button)]:px-1 @max-[32.5rem]:[&_:is(a,button)]:whitespace-nowrap"
          delay="0.6s"
        />
      </div>
    </div>
  );
}

/**
 * No thread open while projects exist: only on the way somewhere (a thread
 * still loading). A way into work, without lists the new-thread map already
 * draws.
 */
function NoOpenThread() {
  const { activeDraftThread, activeThread, defaultProjectRef, handleNewThread } =
    useHandleNewThread();
  const setCommandPaletteOpen = useCommandPaletteStore((store) => store.setOpen);
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-8">
      <ThreadlinesFigure />
      <h2
        className="no-thread-rise text-xl tracking-tight text-foreground"
        style={riseDelay("0.16s")}
      >
        Pick up a thread
      </h2>
      <p className="no-thread-rise mt-2 text-sm text-muted-foreground" style={riseDelay("0.24s")}>
        Open one from the sidebar, or start something new.
      </p>
      <div
        className="no-thread-rise mt-7 flex flex-wrap items-center justify-center gap-2.5"
        style={riseDelay("0.34s")}
      >
        <Button
          data-testid="no-thread-new-thread-button"
          onClick={() =>
            void startNewThreadFromContext({
              activeDraftThread,
              activeThread,
              defaultProjectRef,
              handleNewThread,
            })
          }
          size="sm"
          variant="outline"
        >
          <SquarePenIcon />
          New thread
        </Button>
        <Button
          className="text-muted-foreground hover:text-foreground"
          data-testid="no-thread-search-button"
          onClick={() => setCommandPaletteOpen(true)}
          size="sm"
          variant="ghost"
        >
          <SearchIcon />
          Search
        </Button>
      </div>
      <OpenSourceSupportLinks delay="0.44s" />
    </div>
  );
}
