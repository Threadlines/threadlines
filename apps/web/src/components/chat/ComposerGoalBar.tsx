import {
  type OrchestrationThreadGoal,
  ProviderDriverKind,
  type ServerProvider,
  type ServerProviderGoalCapabilities,
  type ThreadGoalStatus,
} from "@threadlines/contracts";
import { goalEndedByLimit } from "@threadlines/shared/threadGoal";
import { CheckIcon, PauseIcon, PlayIcon, XIcon } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { cn } from "~/lib/utils";
import { enterSends } from "../../composerSendShortcuts";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";

export interface ComposerGoalSetInput {
  readonly objective?: string;
  readonly status?: ThreadGoalStatus;
  readonly tokenBudget?: number | null;
}

/** What a provider's goals offer, which decides the bar's controls. */
export type ThreadGoalControls = ServerProviderGoalCapabilities;

export type GoalEditorFocusField = "objective" | "budget";

const CODEX_GOAL_CONTROLS: ThreadGoalControls = {
  pause: true,
  tokenBudget: true,
  progress: "tokens",
};
const CLAUDE_GOAL_CONTROLS: ThreadGoalControls = {
  pause: false,
  tokenBudget: false,
  progress: "checks",
};

/** Claude's limit when the server doesn't name one: an older server, which refuses more. */
const CLAUDE_GOAL_FALLBACK_MAX_CHARS = 4_000;
const CLAUDE_GOAL_CLEAR_WORDS = new Set(["clear", "stop", "off", "reset", "none", "cancel"]);

/**
 * The goal controls of the agent a goal goes to; null when it has no goals.
 * Uses server-reported `goalCapabilities` when present (including explicit
 * `null` for an older CLI that predates goals), falling back to `driverKind`
 * for older servers that omit the field.
 */
export function threadGoalControls(
  driverKind: ProviderDriverKind | null | undefined,
  provider?: Pick<ServerProvider, "goalCapabilities"> | null,
): ThreadGoalControls | null {
  if (provider?.goalCapabilities !== undefined) {
    return provider.goalCapabilities;
  }
  switch (driverKind) {
    case ProviderDriverKind.make("codex"):
      return CODEX_GOAL_CONTROLS;
    case ProviderDriverKind.make("claudeAgent"):
      return CLAUDE_GOAL_CONTROLS;
    default:
      return null;
  }
}

export function formatGoalChecks(checks: number): string {
  return `${checks} ${checks === 1 ? "check" : "checks"}`;
}

function claudeGoalMaxChars(controls: ThreadGoalControls): number {
  return controls.maxObjectiveChars ?? CLAUDE_GOAL_FALLBACK_MAX_CHARS;
}

export function validateGoalObjective(
  objective: string,
  controls: ThreadGoalControls,
): string | null {
  const trimmed = objective.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (controls.progress === "checks") {
    const maxChars = claudeGoalMaxChars(controls);
    if (trimmed.length > maxChars) {
      return `Claude goals can be at most ${maxChars.toLocaleString("en-US")} characters. Shorten the goal.`;
    }
    if (CLAUDE_GOAL_CLEAR_WORDS.has(trimmed.toLowerCase())) {
      return `Claude reads "${trimmed}" as clearing the goal, not as an objective.`;
    }
  }
  return null;
}

interface ComposerGoalBarProps {
  readonly goal: OrchestrationThreadGoal | null;
  /** Why Threadlines paused the goal while the thread waits; null when it didn't. */
  readonly waitLabel?: string | null;
  readonly controls: ThreadGoalControls;
  /** Whether the thread currently has an active turn running (gates live elapsed ticking). */
  readonly isRunning?: boolean;
  readonly editorOpen: boolean;
  readonly editorFocusField?: GoalEditorFocusField;
  readonly isDispatching: boolean;
  readonly onOpenEditor: (focus?: GoalEditorFocusField) => void;
  readonly onCloseEditor: () => void;
  readonly onSetGoal: (input: ComposerGoalSetInput) => void;
  readonly onClearGoal: () => void;
}

interface GoalPresentation {
  readonly label: string;
  readonly dotClassName: string;
  readonly statusTextClassName: string;
}

const STATUS_PRESENTATION: Record<ThreadGoalStatus, GoalPresentation> = {
  active: {
    label: "Active",
    dotClassName: "bg-success",
    statusTextClassName: "text-muted-foreground",
  },
  paused: {
    label: "Paused",
    dotClassName: "bg-warning",
    statusTextClassName: "text-warning-foreground",
  },
  blocked: {
    label: "Blocked",
    dotClassName: "bg-destructive",
    statusTextClassName: "text-destructive-foreground",
  },
  usageLimited: {
    label: "Usage limited",
    dotClassName: "bg-warning",
    statusTextClassName: "text-warning-foreground",
  },
  budgetLimited: {
    label: "Budget limited",
    dotClassName: "bg-warning",
    statusTextClassName: "text-warning-foreground",
  },
  complete: {
    label: "Complete",
    dotClassName: "bg-primary-graph",
    statusTextClassName: "text-muted-foreground",
  },
};

const ENDED_BY_LIMIT_PRESENTATION: GoalPresentation = {
  label: "Stopped at its limit",
  dotClassName: "bg-warning",
  statusTextClassName: "text-warning-foreground",
};

function goalPresentation(goal: OrchestrationThreadGoal): GoalPresentation {
  return goalEndedByLimit(goal) ? ENDED_BY_LIMIT_PRESENTATION : STATUS_PRESENTATION[goal.status];
}

export function formatGoalTokensCompact(value: number): string {
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : Math.round(millions * 10) / 10}M`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${thousands >= 10 ? Math.round(thousands) : Math.round(thousands * 10) / 10}k`;
  }
  return String(value);
}

export function formatGoalElapsed(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  if (hours > 0) {
    return `${hours}h ${minutes}m`;
  }
  if (minutes > 0) {
    return `${minutes}m`;
  }
  return `${Math.max(0, Math.floor(totalSeconds))}s`;
}

/**
 * Parse a token budget draft: empty means unlimited (`null`), positive integers
 * or shorthand like `50k` / `1.5M` parse to a positive integer, anything else
 * returns `undefined`.
 */
export function parseGoalTokenBudget(draft: string): number | null | undefined {
  const trimmed = draft.trim();
  if (trimmed.length === 0) {
    return null;
  }
  const compact = trimmed.replaceAll(/[_,\s]/gu, "");
  const match = /^(\d+(?:\.\d+)?)([km])?$/i.exec(compact);
  if (!match) {
    return undefined;
  }
  const base = Number(match[1]);
  const suffix = match[2]?.toLowerCase();
  const multiplier = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const computed = Math.round(base * multiplier);
  if (!Number.isFinite(computed) || computed <= 0) {
    return undefined;
  }
  return computed;
}

export function computeLiveGoalElapsedSeconds(
  goal: Pick<OrchestrationThreadGoal, "status" | "timeUsedSeconds" | "updatedAt">,
  nowMs: number,
  isRunning = true,
): number {
  if (goal.status !== "active" || !isRunning) {
    return Math.max(0, goal.timeUsedSeconds);
  }
  const updatedAtMs = Date.parse(goal.updatedAt);
  if (!Number.isFinite(updatedAtMs)) {
    return Math.max(0, goal.timeUsedSeconds);
  }
  const extraSeconds = Math.max(0, Math.floor((nowMs - updatedAtMs) / 1000));
  return Math.max(0, goal.timeUsedSeconds) + extraSeconds;
}

function useLiveGoalElapsedSeconds(
  goal: Pick<OrchestrationThreadGoal, "status" | "timeUsedSeconds" | "updatedAt"> | null,
  isRunning: boolean,
): number {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const shouldTick = goal?.status === "active" && isRunning;
  const currentElapsed = goal ? computeLiveGoalElapsedSeconds(goal, nowMs, isRunning) : 0;

  useEffect(() => {
    if (!shouldTick) {
      return;
    }
    const tickIntervalMs = currentElapsed < 60 ? 1_000 : 15_000;
    const syncNow = () => {
      if (typeof document !== "undefined" && document.hidden) {
        return;
      }
      setNowMs(Date.now());
    };
    const intervalId = window.setInterval(syncNow, tickIntervalMs);
    const onVisibilityChange = () => {
      if (!document.hidden) {
        setNowMs(Date.now());
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      window.clearInterval(intervalId);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [currentElapsed < 60, shouldTick]);

  return currentElapsed;
}

const TOOLTIP_MAX_CHECK_CHARS = 280;

function truncateTooltipText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1).trimEnd()}…` : text;
}

/**
 * Compact goal strip above the composer input (Codex and Claude goal mode).
 * Shows status dot/label, objective, progress (tokens used against budget for
 * Codex, checks run for Claude), and live elapsed time, with clear and
 * pause/resume controls. Expands into an inline editor; `/goal` opens it too.
 */
export function ComposerGoalBar({
  goal,
  waitLabel = null,
  controls,
  isRunning = false,
  editorOpen,
  editorFocusField = "objective",
  isDispatching,
  onOpenEditor,
  onCloseEditor,
  onSetGoal,
  onClearGoal,
}: ComposerGoalBarProps) {
  const elapsedSeconds = useLiveGoalElapsedSeconds(editorOpen ? null : goal, isRunning);

  if (editorOpen) {
    return (
      <ComposerGoalEditor
        key={goal ? goal.threadId : "new-goal"}
        goal={goal}
        controls={controls}
        initialFocus={editorFocusField}
        isDispatching={isDispatching}
        onClose={onCloseEditor}
        onSetGoal={onSetGoal}
      />
    );
  }
  if (!goal) {
    return null;
  }

  const presentation = goalPresentation(goal);
  const endedByLimit = goalEndedByLimit(goal);
  // What is left undone, said in the bar itself: a phone has no tooltip.
  const stopReason = endedByLimit ? goal.lastCheck : undefined;
  const pauseResumeAction = !controls.pause
    ? null
    : goal.status === "active"
      ? ({ label: "Pause goal", nextStatus: "paused", icon: PauseIcon } as const)
      : goal.status === "paused" || goal.status === "blocked" || goal.status === "usageLimited"
        ? ({ label: "Resume goal", nextStatus: "active", icon: PlayIcon } as const)
        : null;
  const showRaiseBudget = goal.status === "budgetLimited" && controls.tokenBudget;
  const statusLabel =
    waitLabel !== null ? waitLabel : goal.status !== "active" ? presentation.label : null;
  const statusLabelClassName =
    waitLabel !== null ? "text-muted-foreground" : presentation.statusTextClassName;

  return (
    <div
      data-composer-goal-bar="true"
      className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-1.5 text-xs select-none sm:flex-nowrap sm:px-4"
    >
      <div className="flex min-w-0 flex-1 basis-[10rem] items-center gap-2">
        {goal.status === "complete" && !endedByLimit ? (
          <CheckIcon
            className="size-3 shrink-0 text-primary-graph"
            aria-label="Goal complete"
            data-goal-complete="true"
          />
        ) : (
          <span
            className={cn(
              "size-1.5 shrink-0 rounded-full",
              presentation.dotClassName,
              // Beside the objective's line, not between it and the reason.
              stopReason !== undefined && "mt-[5px] self-start",
            )}
            aria-label={`Goal ${presentation.label.toLowerCase()}`}
            role="img"
          />
        )}
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                className="min-w-0 flex-1 text-left text-foreground hover:text-foreground focus-visible:outline-none focus-visible:underline"
                aria-label="Edit goal"
                onClick={() => onOpenEditor("objective")}
              >
                <span className="block truncate">{goal.objective}</span>
                {stopReason !== undefined ? (
                  <span className="line-clamp-2 text-muted-foreground" data-goal-stop-reason="true">
                    {stopReason}
                  </span>
                ) : null}
              </button>
            }
          />
          <TooltipPopup
            side="top"
            align="start"
            className="max-w-sm whitespace-pre-wrap break-words"
          >
            <div className="space-y-1">
              <div className="font-medium">
                {presentation.label}
                {endedByLimit ? ": " : " goal: "}
                {truncateTooltipText(goal.objective, 200)}
              </div>
              {goal.lastCheck ? (
                <div className="text-muted-foreground">
                  {truncateTooltipText(goal.lastCheck, TOOLTIP_MAX_CHECK_CHARS)}
                </div>
              ) : null}
            </div>
          </TooltipPopup>
        </Tooltip>
      </div>
      <div className="flex w-full shrink-0 items-center justify-between gap-2 pl-3.5 sm:ml-auto sm:w-auto sm:justify-end sm:pl-0">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
          {statusLabel !== null ? (
            <span
              className={cn("shrink-0", statusLabelClassName)}
              data-goal-wait-label={waitLabel !== null ? "true" : undefined}
              data-goal-status-label="true"
            >
              {statusLabel}
            </span>
          ) : null}
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {controls.progress === "checks" ? (
              formatGoalChecks(goal.checks ?? 0)
            ) : (
              <>
                {formatGoalTokensCompact(goal.tokensUsed)}
                {goal.tokenBudget !== null
                  ? ` / ${formatGoalTokensCompact(goal.tokenBudget)}`
                  : null}
              </>
            )}
          </span>
          <span className="shrink-0 tabular-nums text-muted-foreground">
            {formatGoalElapsed(elapsedSeconds)}
          </span>
        </div>
        <div className="flex shrink-0 items-center gap-0.5">
          {showRaiseBudget ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={isDispatching}
              onClick={() => onOpenEditor("budget")}
            >
              Raise budget
            </Button>
          ) : null}
          {pauseResumeAction ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={pauseResumeAction.label}
                    disabled={isDispatching}
                    onClick={() => onSetGoal({ status: pauseResumeAction.nextStatus })}
                  >
                    <pauseResumeAction.icon className="size-3.5" />
                  </Button>
                }
              />
              <TooltipPopup side="top">{pauseResumeAction.label}</TooltipPopup>
            </Tooltip>
          ) : null}
          <GoalClearButton
            isDispatching={isDispatching}
            // Clearing a live goal abandons work in flight; clearing a finished
            // one is just tidying up, so the confirm step only guards live goals.
            requireConfirm={goal.status !== "complete"}
            onClearGoal={onClearGoal}
          />
        </div>
      </div>
    </div>
  );
}

/**
 * Clearing detaches a goal the agent is actively driving toward, so the ✕ arms a
 * destructive confirm instead of firing immediately; the armed state reverts
 * on its own after a beat if the user looks away.
 */
function GoalClearButton({
  isDispatching,
  requireConfirm,
  onClearGoal,
}: {
  readonly isDispatching: boolean;
  readonly requireConfirm: boolean;
  readonly onClearGoal: () => void;
}) {
  const [confirming, setConfirming] = useState(false);

  useEffect(() => {
    if (!confirming) {
      return;
    }
    const timeoutId = window.setTimeout(() => setConfirming(false), 4000);
    return () => window.clearTimeout(timeoutId);
  }, [confirming]);

  if (confirming) {
    return (
      <Button
        size="xs"
        variant="destructive-outline"
        aria-label="Confirm clear goal"
        disabled={isDispatching}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          setConfirming(false);
          onClearGoal();
        }}
        onBlur={() => setConfirming(false)}
      >
        Clear goal?
      </Button>
    );
  }

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            size="icon-xs"
            variant="ghost"
            aria-label="Clear goal"
            className={
              requireConfirm ? "text-muted-foreground hover:text-destructive-foreground" : ""
            }
            disabled={isDispatching}
            onClick={() => {
              if (requireConfirm) {
                setConfirming(true);
                return;
              }
              onClearGoal();
            }}
          >
            <XIcon className="size-3.5" />
          </Button>
        }
      />
      <TooltipPopup side="top">Clear goal</TooltipPopup>
    </Tooltip>
  );
}

function ComposerGoalEditor({
  goal,
  controls,
  initialFocus,
  isDispatching,
  onClose,
  onSetGoal,
}: {
  readonly goal: OrchestrationThreadGoal | null;
  readonly controls: ThreadGoalControls;
  readonly initialFocus: GoalEditorFocusField;
  readonly isDispatching: boolean;
  readonly onClose: () => void;
  readonly onSetGoal: (input: ComposerGoalSetInput) => void;
}) {
  const [objectiveDraft, setObjectiveDraft] = useState(goal?.objective ?? "");
  const [tokenBudgetDraft, setTokenBudgetDraft] = useState(
    goal?.tokenBudget != null ? String(goal.tokenBudget) : "",
  );
  const objectiveRef = useRef<HTMLTextAreaElement | null>(null);
  const budgetRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (initialFocus === "budget" && controls.tokenBudget && budgetRef.current) {
      budgetRef.current.focus();
      budgetRef.current.select();
      return;
    }
    objectiveRef.current?.focus();
    objectiveRef.current?.setSelectionRange(
      objectiveRef.current.value.length,
      objectiveRef.current.value.length,
    );
  }, [controls.tokenBudget, initialFocus]);

  const trimmedObjective = objectiveDraft.trim();
  const objectiveError = validateGoalObjective(trimmedObjective, controls);
  const tokenBudget = controls.tokenBudget ? parseGoalTokenBudget(tokenBudgetDraft) : null;
  const tokenBudgetInvalid = tokenBudget === undefined;
  const canSubmit =
    trimmedObjective.length > 0 && objectiveError === null && !tokenBudgetInvalid && !isDispatching;

  const isImeComposing = (event: React.KeyboardEvent) =>
    event.nativeEvent.isComposing || event.keyCode === 229;

  const submit = () => {
    if (!canSubmit) {
      return;
    }
    // Editing a finished, limited, or blocked goal re-arms it — Codex only
    // resumes driving once the goal is active again. A deliberately paused
    // goal stays paused; resume is its own control.
    const reactivate = goal !== null && goal.status !== "active" && goal.status !== "paused";
    onSetGoal({
      objective: trimmedObjective,
      ...(controls.tokenBudget ? { tokenBudget: tokenBudget ?? null } : {}),
      ...(reactivate ? { status: "active" as const } : {}),
    });
  };

  const maxChars = claudeGoalMaxChars(controls);
  const showCharCount = controls.progress === "checks" && trimmedObjective.length >= maxChars - 800;
  const goalStatus = goal ? goalPresentation(goal) : null;

  return (
    <div data-composer-goal-editor="true" className="space-y-2 px-3 py-2.5 sm:px-4">
      <div className="flex items-center gap-2 select-none">
        <span className="text-xs font-medium text-foreground">
          {goal ? "Edit goal" : "Set a goal"}
        </span>
        {goalStatus ? (
          <span className={cn("text-xs", goalStatus.statusTextClassName)}>{goalStatus.label}</span>
        ) : null}
        <span className="min-w-0 flex-1" />
        <Button size="icon-xs" variant="ghost" aria-label="Close goal editor" onClick={onClose}>
          <XIcon className="size-3.5" />
        </Button>
      </div>
      {goal?.lastCheck ? (
        <div
          data-goal-last-check="true"
          className="surface-group rounded-lg px-2.5 py-1.5 text-xs text-muted-foreground"
        >
          <span className="font-medium text-foreground">Last check: </span>
          {goal.lastCheck}
        </div>
      ) : null}
      <Textarea
        ref={objectiveRef}
        size="sm"
        rows={2}
        value={objectiveDraft}
        aria-invalid={objectiveError !== null}
        placeholder='Objective for the agent to drive toward, e.g. "Get the test suite green and open a PR"'
        onChange={(event) => setObjectiveDraft(event.target.value)}
        onKeyDown={(event) => {
          if (isImeComposing(event)) {
            return;
          }
          if (event.key === "Enter" && enterSends(event.nativeEvent)) {
            event.preventDefault();
            submit();
          }
          if (event.key === "Escape") {
            event.preventDefault();
            onClose();
          }
        }}
      />
      {objectiveError !== null ? (
        <p className="text-xs text-destructive-foreground" role="alert">
          {objectiveError}
        </p>
      ) : tokenBudgetInvalid ? (
        <p className="text-xs text-destructive-foreground" role="alert">
          Enter a positive token budget, like 500k or 2M (or leave blank for no cap).
        </p>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {controls.tokenBudget ? (
          <Input
            ref={budgetRef}
            size="sm"
            inputMode="text"
            value={tokenBudgetDraft}
            placeholder="Token budget, e.g. 500k"
            aria-invalid={tokenBudgetInvalid}
            className="w-44"
            onChange={(event) => setTokenBudgetDraft(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) {
                return;
              }
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                onClose();
              }
            }}
          />
        ) : (
          <span className="text-xs text-muted-foreground select-none">
            Checked each time the agent stops
            {showCharCount
              ? ` · ${trimmedObjective.length.toLocaleString("en-US")} / ${maxChars.toLocaleString("en-US")}`
              : null}
          </span>
        )}
        <span className="min-w-0 flex-1" />
        <Button size="xs" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
        <Button size="xs" disabled={!canSubmit} onClick={submit}>
          {goal ? "Update goal" : "Set goal"}
        </Button>
      </div>
    </div>
  );
}
