import type { ScheduledTask } from "@threadlines/contracts";
import { CalendarPlusIcon, LayersIcon } from "lucide-react";

import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { useScheduledTaskGroups } from "../../lib/scheduledTasksState";
import { cn } from "../../lib/utils";
import { ChromeIconButton, ChromeTooltip } from "../sidebar/ChromeIconButton";
import { DestinationListHeader } from "../sidebar/DestinationListHeader";
import { DestinationListRow } from "../sidebar/DestinationListRow";
import { SidebarContent, useCloseSidebarSheet } from "../ui/sidebar";
import {
  describeNextRun,
  describeTaskSchedule,
  taskNeedsAttention,
  taskRunIndicator,
} from "./scheduled.logic";
import { CheckBacksListSection } from "./ScheduledCheckBacks";
import { useScheduledNavigation, useScheduledSearch } from "./useScheduledPage";

function TaskRow({
  task,
  selected,
  nowMs,
  onSelect,
}: {
  readonly task: ScheduledTask;
  readonly selected: boolean;
  readonly nowMs: number;
  readonly onSelect: () => void;
}) {
  const indicator = taskRunIndicator(task);
  return (
    <li>
      <button
        type="button"
        data-testid={`scheduled-list-task-${task.id}`}
        aria-pressed={selected}
        className={cn(
          "flex w-full min-w-0 cursor-pointer flex-col rounded-lg px-2 py-1.5 text-left transition-colors select-none focus-ring",
          selected ? "bg-sidebar-accent" : "hover:bg-sidebar-accent/60 active:bg-sidebar-accent/80",
        )}
        onClick={onSelect}
      >
        <span className="flex min-w-0 items-center gap-2">
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-[13.5px] leading-[19px] font-medium",
              task.status === "active" ? "text-foreground" : "text-muted-foreground",
            )}
          >
            {task.name}
          </span>
          {indicator ? (
            <span
              role="img"
              aria-label={
                task.workingRuns > 0
                  ? "A run is working"
                  : indicator.problems
                    ? indicator.label
                    : `Last run: ${indicator.label}`
              }
              className={cn("size-[7px] shrink-0 rounded-full", indicator.dotClass)}
            />
          ) : null}
        </span>
        <span className="truncate text-[12px] leading-[17px] text-muted-foreground">
          {describeTaskSchedule(task)}
        </span>
        <span className="truncate font-mono text-[10.5px] leading-4 text-muted-foreground">
          {describeNextRun(task, nowMs)}
        </span>
      </button>
    </li>
  );
}

/**
 * The Scheduled page's list beside the rail: All tasks (the page's own
 * overview), then every task on every connected computer that runs them,
 * grouped by computer when there are several, then the threads agents will
 * come back to. Choosing a task opens it in the page, and a check-back its
 * thread; New task opens the form.
 */
export function ScheduledTasksList() {
  const nowMs = useRelativeTimeTick(30_000);
  const groups = useScheduledTaskGroups();
  const search = useScheduledSearch();
  const navigation = useScheduledNavigation();
  // On a phone the list is a sheet over the page: choosing anything closes it.
  const closeSheet = useCloseSidebarSheet();
  const grouped = groups.length > 1;
  const tasks = groups.flatMap((group) => group.tasks ?? []);
  const empty = tasks.length === 0;
  const active = tasks.filter((task) => task.status === "active").length;

  return (
    <>
      <DestinationListHeader
        title="Scheduled"
        action={
          <ChromeIconButton
            size="titlebar"
            side="bottom"
            label="New task"
            testId="scheduled-list-new-task"
            disabled={groups.length === 0}
            tooltip={
              <ChromeTooltip
                label="New task"
                detail={groups.length === 0 ? "No computer runs scheduled tasks yet." : null}
              />
            }
            onClick={() => {
              closeSheet();
              navigation.newTask();
            }}
          >
            <CalendarPlusIcon aria-hidden="true" />
          </ChromeIconButton>
        }
      />
      <SidebarContent className="px-2 pb-3" data-testid="scheduled-tasks-list">
        {/* With no tasks the page itself says so; the list stays quiet, but
            for any check-backs. */}
        {empty ? null : (
          <ul className="flex flex-col gap-0.5">
            <DestinationListRow
              testId="scheduled-list-all"
              selected={search.task === undefined && search.view === undefined}
              icon={<LayersIcon aria-hidden="true" className="size-4" />}
              title="All tasks"
              meta={active === 0 ? null : `${active} active`}
              needsYou={tasks.filter(taskNeedsAttention).length}
              working={tasks.filter((task) => task.workingRuns > 0).length}
              onSelect={() => {
                closeSheet();
                navigation.showAll();
              }}
            />
          </ul>
        )}
        {empty
          ? null
          : groups.map((group) =>
              (group.tasks ?? []).length === 0 ? null : (
                <section key={group.environment.environmentId} className="flex flex-col">
                  {grouped ? (
                    <h3 className="truncate px-2 pt-2.5 pb-1 text-[11px] font-medium text-muted-foreground">
                      {group.environment.label}
                    </h3>
                  ) : null}
                  <ul className="flex flex-col gap-0.5">
                    {(group.tasks ?? []).map((task) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        nowMs={nowMs}
                        selected={
                          search.environment === group.environment.environmentId &&
                          search.task === task.id
                        }
                        onSelect={() => {
                          closeSheet();
                          navigation.openTask({
                            environmentId: group.environment.environmentId,
                            taskId: task.id,
                          });
                        }}
                      />
                    ))}
                  </ul>
                </section>
              ),
            )}
        <CheckBacksListSection />
      </SidebarContent>
    </>
  );
}
