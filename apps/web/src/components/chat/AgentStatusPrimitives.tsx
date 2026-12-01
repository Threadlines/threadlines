import type { OrchestrationWorkflowRun } from "@threadlines/contracts";
import { countWorkflowAgents } from "@threadlines/shared/workflowRuns";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import { workflowPhaseGroups } from "./workflowRunView";

export type AgentStatusKind =
  | "running"
  | "waiting"
  | "retrying"
  | "failed"
  | "stopped"
  | "completed"
  | "queued";

/** Inset hairline divider between rows inside a quiet `surface-group`. */
export const GROUP_ROW_DIVIDER_CLASS =
  "relative [&+&]:before:pointer-events-none [&+&]:before:absolute [&+&]:before:top-0 [&+&]:before:right-0 [&+&]:before:left-3 [&+&]:before:h-px [&+&]:before:bg-(--group-divider)";

/**
 * Leading 14px icon/status slot so dots, provider glyphs, and workflow icons
 * all share one left axis across every row in a group.
 */
export function RowLeadSlot({
  children,
  className,
}: {
  readonly children: ReactNode;
  readonly className?: string;
}) {
  return (
    <span
      className={cn("inline-flex size-3.5 shrink-0 items-center justify-center", className)}
      aria-hidden="true"
    >
      {children}
    </span>
  );
}

/**
 * Quiet status indicator: filled blue while running, filled amber while
 * waiting or retrying, filled red on failure, hollow ring once settled.
 */
export function AgentStatusDot({
  status,
  halo = true,
  className,
}: {
  readonly status: AgentStatusKind;
  readonly halo?: boolean;
  readonly className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      data-agent-status-dot={status}
      className={cn(
        "block size-[7px] shrink-0 rounded-full",
        status === "running" && [
          "bg-primary-graph",
          halo && "shadow-[0_0_0_2.5px_color-mix(in_srgb,var(--primary-graph)_22%,transparent)]",
        ],
        status === "waiting" && [
          "bg-warning",
          halo && "shadow-[0_0_0_2.5px_color-mix(in_srgb,var(--warning)_22%,transparent)]",
        ],
        status === "retrying" && "bg-warning",
        status === "failed" && "bg-destructive",
        status === "completed" && "shadow-[inset_0_0_0_1.5px_var(--muted-foreground)]",
        status === "stopped" && "opacity-70 shadow-[inset_0_0_0_1.5px_var(--muted-foreground)]",
        status === "queued" && "opacity-45 shadow-[inset_0_0_0_1.5px_var(--muted-foreground)]",
        className,
      )}
    />
  );
}

/** Sentence-case section heading above a quiet group, aligned with row text. */
export function AgentSectionHeading({
  title,
  meta,
  className,
  ...props
}: {
  readonly title: ReactNode;
  readonly meta?: ReactNode;
  readonly className?: string;
} & Record<`data-${string}`, string>) {
  return (
    <div
      className={cn(
        "flex items-baseline justify-between gap-2 px-1 text-[12px] leading-4 select-none",
        className,
      )}
      {...props}
    >
      <span className="min-w-0 truncate font-semibold text-muted-foreground">{title}</span>
      {meta !== undefined && meta !== null ? (
        <span className="shrink-0 font-mono text-[11px] font-normal text-muted-foreground tabular-nums">
          {meta}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Segmented 3px phase progress bar for a workflow run. Each phase gets one
 * segment proportional to its own finished agents; a run without phases renders
 * a single bar for the whole run.
 */
export function WorkflowPhaseBar({
  run,
  nowMs = 0,
  className,
}: {
  readonly run: Pick<OrchestrationWorkflowRun, "phases" | "agents" | "status">;
  readonly nowMs?: number;
  readonly className?: string;
}) {
  const counts = countWorkflowAgents(run.agents);
  const groups = workflowPhaseGroups(run, nowMs);
  const segments =
    groups.length > 0
      ? groups.map((group, index) => {
          const total = group.agents.length;
          const settled = group.done + group.failed + group.skipped;
          const pct = total > 0 ? Math.round((settled / total) * 100) : 0;
          const failed = group.state === "failed";
          const done = group.state === "done" || (total > 0 && settled >= total);
          const active = group.state === "live" && (group.running > 0 || settled > 0);
          return {
            key: group.phase ? String(group.phase.index) : `loose-${index}`,
            pct: done ? 100 : active ? Math.max(pct, 12) : pct,
            tone: failed ? "failed" : done ? "done" : active ? "running" : "idle",
          } as const;
        })
      : [
          {
            key: "all",
            pct:
              counts.total > 0
                ? Math.round(((counts.done + counts.failed + counts.skipped) / counts.total) * 100)
                : 0,
            tone:
              run.status === "failed" || run.status === "lost"
                ? ("failed" as const)
                : run.status === "running"
                  ? ("running" as const)
                  : ("done" as const),
          },
        ];

  const label =
    counts.total > 0 ? `${counts.done} of ${counts.total} agents done` : "Workflow progress";

  return (
    <div
      role="img"
      aria-label={label}
      data-workflow-phase-bar="true"
      className={cn("flex h-[3px] w-full gap-[3px]", className)}
    >
      {segments.map((segment) => (
        <span key={segment.key} className="relative flex-1 overflow-hidden rounded-[2px] bg-border">
          {segment.pct > 0 ? (
            <span
              className={cn(
                "absolute inset-y-0 left-0 rounded-[2px]",
                segment.tone === "running" && "bg-primary-graph",
                segment.tone === "failed" && "bg-destructive",
                segment.tone === "done" && "bg-muted-foreground/55",
              )}
              style={{ width: `${segment.pct}%` }}
            />
          ) : null}
        </span>
      ))}
    </div>
  );
}
