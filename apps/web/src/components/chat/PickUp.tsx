/**
 * Home on a later day, for a new install (gettingStarted.ts): the threads left
 * from before today with the one thing to do in each, a question about what
 * changed since, and a tip to have the project checked every morning.
 *
 * @module PickUp
 */
import { scopeThreadRef } from "@threadlines/client-runtime";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import { useNavigate } from "@tanstack/react-router";
import { XIcon } from "lucide-react";
import { useEffect, useMemo } from "react";

import {
  composerDraftHasUserContent,
  type ComposerThreadTarget,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { closeGettingStarted, recordNextStep, useGettingStarted } from "../../gettingStarted";
import { useInboxThreads } from "../../hooks/useInboxThreads";
import { useLocalDayStartMs } from "../../hooks/useLocalDayStartMs";
import { useGitStatus } from "../../lib/gitStatusState";
import { formatLocalCalendarDay } from "../../lib/githubStarPrompt.logic";
import { useScheduledTaskGroups } from "../../lib/scheduledTasksState";
import { threadUserMessageAt } from "../../lib/threadSort";
import { buildThreadRouteParams } from "../../threadRoutes";
import type { Project } from "../../types";
import { prefillNewTask } from "../scheduled/newTaskPrefill";
import { useScheduledNavigation } from "../scheduled/useScheduledNavigation";
import { riseDelay } from "../ThreadlinesFigure";
import { Button } from "../ui/button";
import { dayInWords, pickUpAction, type PickUpCandidate, selectPickUps } from "./pickUp.logic";

/** False on an install's first day, and on every install but a new one. */
function useIsLaterDay(): boolean {
  const record = useGettingStarted();
  const today = formatLocalCalendarDay(new Date(useLocalDayStartMs()));
  return record !== null && record.startedDay < today;
}

export function usePickUps(): ReadonlyArray<PickUpCandidate> {
  const isLaterDay = useIsLaterDay();
  const dayStartMs = useLocalDayStartMs();
  const { entries, generalChatEntries } = useInboxThreads();
  return useMemo(
    () =>
      isLaterDay
        ? selectPickUps(
            [
              ...entries.map((entry) => ({
                threadKey: entry.threadKey,
                thread: entry.thread,
                statusLabel: entry.status?.label ?? null,
                projectLabel: entry.projectLabel,
                isOut: entry.isDone || entry.outOfReach,
              })),
              ...generalChatEntries.map((entry) => ({
                threadKey: entry.threadKey,
                thread: entry.thread,
                statusLabel: entry.status?.label ?? null,
                projectLabel: null,
                isOut: false,
              })),
            ],
            dayStartMs,
          )
        : [],
    [dayStartMs, entries, generalChatEntries, isLaterDay],
  );
}

/** The folder a thread's changes are in, when it made any. */
function changesCwd(thread: PickUpCandidate["thread"], project: Project | undefined) {
  if (thread.cumulativeDiffStat === null || project?.kind === "general-chat") return null;
  return resolveThreadWorkingCwd({
    projectCwd: project?.cwd,
    worktreePath: thread.worktreePath,
    effectiveCwd: thread.effectiveCwd,
  });
}

export function PickUp({ project }: { readonly project: Project | null }) {
  const pickUps = usePickUps();
  const { projects, sidebarProjects } = useInboxThreads();
  const count = pickUps.length;
  // Threads in one folder see the same files: only the first says so.
  const cwdByKey = useMemo(() => {
    const seen = new Set<string>();
    const byKey = new Map<string, string>();
    for (const { thread, threadKey } of pickUps) {
      const cwd = changesCwd(
        thread,
        projects.find(
          ({ id, environmentId }) =>
            id === thread.projectId && environmentId === thread.environmentId,
        ),
      );
      const folder = `${thread.environmentId}:${cwd}`;
      if (cwd === null || seen.has(folder)) continue;
      seen.add(folder);
      byKey.set(threadKey, cwd);
    }
    return byKey;
  }, [pickUps, projects]);
  useEffect(() => {
    if (count > 0) recordNextStep({ kind: "pick_up_shown", threads: count });
  }, [count]);
  if (count === 0) return null;
  return (
    <section
      aria-labelledby="pick-up-title"
      className="no-thread-rise mb-8 w-full"
      data-testid="pick-up"
      style={riseDelay("0.05s")}
    >
      <h2 id="pick-up-title" className="px-2 text-sm font-medium text-foreground select-none">
        Pick up where you left off
      </h2>
      <ul className="mt-1">
        {pickUps.map((candidate) => (
          <li key={candidate.threadKey}>
            <PickUpRow
              candidate={candidate}
              cwd={cwdByKey.get(candidate.threadKey) ?? null}
              showsProject={sidebarProjects.length > 1}
            />
          </li>
        ))}
      </ul>
      {project ? <MorningCheckTip project={project} /> : null}
    </section>
  );
}

function PickUpRow({
  candidate,
  cwd,
  showsProject,
}: {
  readonly candidate: PickUpCandidate;
  readonly cwd: string | null;
  readonly showsProject: boolean;
}) {
  const navigate = useNavigate();
  const dayStartMs = useLocalDayStartMs();
  const { thread, projectLabel } = candidate;
  const threadRef = scopeThreadRef(thread.environmentId, thread.id);
  const hasDraft = useComposerDraftStore((state) =>
    composerDraftHasUserContent(state.getComposerDraft(threadRef)),
  );
  const status = useGitStatus({ environmentId: thread.environmentId, cwd, localOnly: true });
  const { action, label, caption } = pickUpAction({
    candidate,
    hasDraft,
    changedFiles: cwd === null ? null : (status.data?.workingTree.files.length ?? null),
    dayStartMs,
  });
  return (
    <div className="relative flex items-center gap-3 rounded-lg px-2 py-2 transition-colors select-none hover:bg-muted/70">
      <div className="min-w-0 flex-1">
        <p className="truncate text-[15px] text-foreground">{thread.title}</p>
        <p className="truncate text-xs text-muted-foreground">
          {showsProject && projectLabel ? `${projectLabel} · ${caption}` : caption}
        </p>
      </div>
      <Button
        size="sm"
        variant="outline"
        aria-label={`${label}: ${thread.title}`}
        // The whole row opens it.
        className="static shrink-0 after:absolute after:inset-0 after:rounded-lg after:content-['']"
        data-thread-key={candidate.threadKey}
        onClick={() => {
          recordNextStep({ kind: "pick_up_clicked", action });
          void navigate({
            to: "/$environmentId/$threadId",
            params: buildThreadRouteParams(threadRef),
            // The diff rather than Source Control, which closes itself on a phone.
            ...(action === "review"
              ? { search: { diff: "1" as const, diffMode: "workingTree" as const } }
              : {}),
          });
        }}
      >
        {label}
      </Button>
    </div>
  );
}

// Each run is a new thread, which knows of no earlier check.
const MORNING_CHECK_PROMPT =
  "Look at what changed in this project in the last 24 hours. Tell me if anything is broken or unfinished. Don't change any files.";

/** Only while no computer has a task, and never while that is still unknown. */
function MorningCheckTip({ project }: { readonly project: Project }) {
  const record = useGettingStarted();
  const groups = useScheduledTaskGroups();
  const navigation = useScheduledNavigation();
  if (
    record === null ||
    record.closed.includes("schedule_tip") ||
    project.kind === "general-chat" ||
    !groups.some((group) => group.environment.environmentId === project.environmentId) ||
    groups.some((group) => group.tasks === null || group.tasks.length > 0)
  ) {
    return null;
  }
  return (
    <div
      className="mt-2 flex items-center gap-2 px-2 text-xs text-muted-foreground"
      data-testid="morning-check-tip"
    >
      <p className="min-w-0 flex-1 select-none">
        Check {project.name} every morning. An agent tells you what changed and if anything is
        broken.
      </p>
      <Button
        size="xs"
        variant="outline"
        onClick={() => {
          recordNextStep({ kind: "pick_up_clicked", action: "set_up_schedule" });
          prefillNewTask({
            environmentId: project.environmentId,
            projectId: project.id,
            name: "Morning check",
            prompt: MORNING_CHECK_PROMPT,
          });
          navigation.newTask();
        }}
      >
        Set up
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Hide this tip"
        className="text-muted-foreground"
        onClick={() => {
          recordNextStep({ kind: "pick_up_clicked", action: "close_schedule" });
          closeGettingStarted("schedule_tip");
        }}
      >
        <XIcon />
      </Button>
    </div>
  );
}

/** One question to start the day with, for a project the user worked in before today. */
export function WhatChangedPrompt({
  project,
  composerTarget,
  className,
  onStarter,
}: {
  readonly project: Project | null;
  readonly composerTarget: ComposerThreadTarget;
  readonly className: string;
  readonly onStarter: (prompt: string) => void;
}) {
  const isLaterDay = useIsLaterDay();
  const dayStartMs = useLocalDayStartMs();
  const { sidebarThreads } = useInboxThreads();
  const lastMessageAt = isLaterDay
    ? sidebarThreads
        .filter(
          (thread) =>
            thread.environmentId === project?.environmentId && thread.projectId === project.id,
        )
        .flatMap((thread) => threadUserMessageAt(thread) ?? [])
        .filter((at) => Date.parse(at) < dayStartMs)
        .toSorted()
        .at(-1)
    : undefined;
  const hasContent = useComposerDraftStore((state) =>
    composerDraftHasUserContent(state.getComposerDraft(composerTarget)),
  );
  const isOffered = project !== null && lastMessageAt !== undefined && !hasContent;
  const status = useGitStatus({
    environmentId: isOffered ? project.environmentId : null,
    cwd: isOffered ? project.cwd : null,
    localOnly: true,
  });
  if (!isOffered || status.data?.isRepo !== true) return null;
  const text = `What changed here since ${dayInWords(lastMessageAt, dayStartMs)}?`;
  return (
    <div className={className} data-testid="what-changed-prompt">
      <Button
        size="sm"
        variant="outline"
        onClick={() => {
          recordNextStep({ kind: "pick_up_clicked", action: "what_changed" });
          onStarter(text);
        }}
      >
        {text}
      </Button>
    </div>
  );
}
