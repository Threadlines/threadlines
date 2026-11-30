import type {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSubagentTranscriptResult,
  ThreadId,
} from "@threadlines/contracts";
import { ArrowUpIcon, BotIcon, ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import {
  formatSubagentDisplayName,
  isActiveSubagentStatus,
  type SubagentProgressItem,
  type WorkLogEntry,
} from "../../session-logic";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { formatContextWindowTokensCompact } from "../../lib/contextWindow";
import { useServerProviders } from "../../rpc/serverState";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { TooltipWrapper } from "../ui/tooltip";
import { normalizeSubagentInlineText, type SubagentDisplayDetails } from "./threadActivity";
import { formatSubagentDuration, resolveSubagentModelLabel } from "./subagentMeta";
import { FactsGroup, type Fact } from "./FactsGroup";
import { SubagentTranscript, ThreadEnd } from "./SubagentTranscript";
import { formatLiveAgentStep, resolveSubagentProvider } from "./agentsPanel.logic";
import { layoutStops, type StrandNodeState } from "./agentsStrandGeometry";
import { StrandArt } from "./StrandArt";
import { AgentProviderGlyph } from "./ProviderInstanceIcon";
import { sendSubagentInput } from "./subagentTranscriptClient";
import {
  beginSubagentSend,
  finishSubagentSend,
  getSubagentDraft,
  isSubagentSendPending,
  setSubagentDraft,
  subscribeSubagentDrafts,
  subagentDraftKey,
} from "./subagentDrafts";

export interface SubagentInspectorSibling {
  readonly agentThreadId: string;
  readonly name: string;
  readonly state: StrandNodeState;
}

interface SubagentInspectorProps {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  item: SubagentProgressItem;
  activityEntries?: ReadonlyArray<WorkLogEntry> | undefined;
  details: SubagentDisplayDetails;
  cwd?: string | undefined;
  /** `back` returns to a list the inspector was drilled into (the agents
   *  panel); `close` dismisses the surface entirely (the dialog). */
  dismissVariant?: "close" | "back";
  /** The provider can take a message straight to this agent (Codex). The
   *  composer only shows while the agent is live. */
  canSendInput?: boolean | undefined;
  onMessageThroughParent?: ((agentName: string) => void) | undefined;
  /** The thread's own provider: the mark for an agent with no provider on
   *  record, and how a Claude agent (reached only through its parent) is told
   *  apart. */
  threadProviderInstanceId?: ProviderInstanceId | null | undefined;
  threadProviderKind?: string | null | undefined;
  /** The agents to switch between without going back: the current turn's
   *  agents in the panel's order, this one included. */
  siblings?: ReadonlyArray<SubagentInspectorSibling> | undefined;
  onSelectSibling?: ((agentThreadId: string) => void) | undefined;
  /** The agent that started this one, when it is on record. */
  parent?: { readonly agentThreadId: string; readonly name: string } | null | undefined;
  onOpenParent?: ((agentThreadId: string) => void) | undefined;
  onClose: () => void;
}

/** The status word, coloured only for the states that want the reader. */
const STATUS_WORD: Record<SubagentProgressItem["status"], { label: string; className: string }> = {
  starting: { label: "Starting", className: "text-primary-readable" },
  running: { label: "Running", className: "text-primary-readable" },
  waiting: { label: "Needs you", className: "text-warning-foreground" },
  failed: { label: "Failed", className: "text-destructive-foreground" },
  interrupted: { label: "Stopped", className: "text-muted-foreground" },
  completed: { label: "Done", className: "text-muted-foreground" },
};

/** How a sibling stop names its state to a screen reader. */
const STOP_STATE_WORD: Record<StrandNodeState, string> = {
  running: "running",
  waiting: "needs you",
  failed: "failed",
  stopped: "stopped",
  completed: "done",
  queued: "queued",
  retrying: "retrying",
  trunk: "done",
  dot: "done",
};

/** The terminal stop at the end of a settled agent's thread. */
function terminalNoticeFor(item: SubagentProgressItem) {
  switch (item.status) {
    case "interrupted":
      return {
        label: "Stopped before completion",
        createdAt: item.updatedAt,
        tone: "stopped",
      } as const;
    case "failed":
      return {
        label: "Failed before it finished",
        createdAt: item.updatedAt,
        tone: "failed",
      } as const;
    case "completed":
      return { label: "Reported back", createdAt: item.updatedAt, tone: "completed" } as const;
    default:
      return null;
  }
}

type FooterKind = "field" | "parentOnly" | "claude" | "unknown" | "checking" | null;

export function SubagentInspector({
  environmentId,
  threadId,
  item,
  activityEntries,
  details,
  cwd,
  dismissVariant = "close",
  canSendInput = false,
  onMessageThroughParent,
  threadProviderInstanceId,
  threadProviderKind,
  siblings,
  onSelectSibling,
  parent = null,
  onOpenParent,
  onClose,
}: SubagentInspectorProps) {
  const [providerAgent, setProviderAgent] = useState<ProviderSubagentTranscriptResult["agent"]>();
  const [transcriptInstruction, setTranscriptInstruction] = useState<string | null>(null);
  const [goalExpanded, setGoalExpanded] = useState(false);
  const providers = useServerProviders();
  const displayName = formatSubagentDisplayName(item);
  const active = isActiveSubagentStatus(item.status);
  const nowMs = useRelativeTimeTick(active ? 1_000 : 60_000);
  const transcriptAgentId = item.transcriptAgentId ?? item.agentThreadId;
  const agentProvider = resolveSubagentProvider(item);
  const agentDriverKind = agentProvider?.driverKind ?? threadProviderKind ?? null;
  const isClaudeAgent = agentDriverKind?.toLowerCase().includes("claude") ?? false;
  const handleAgentResolved = useCallback((agent: ProviderSubagentTranscriptResult["agent"]) => {
    setProviderAgent(agent);
  }, []);
  const handleInstructionResolved = useCallback((text: string | null) => {
    setTranscriptInstruction(text);
  }, []);
  // The spawning tool call rarely names the model a Claude agent runs on; the
  // provider's own record of the agent does.
  const model = item.model ?? providerAgent?.model ?? null;
  const modelLabel = resolveSubagentModelLabel(providers, model);
  // Codex's native spawn activity does not carry the prompt, but its stored
  // child thread exposes that prompt as the provider description/preview.
  const providerGoal = providerAgent?.description?.trim() || null;
  const goal = details.goal ?? providerGoal;
  // The instruction block in the transcript already carries this text, in full
  // and unclamped, so the header does not say it a second time. Comparing the
  // rendered text rather than the provider covers both shapes: a Codex child
  // whose block is standing in the objective, and a Claude child whose leading
  // message is the prompt the objective was derived from.
  const goalShownInTranscript =
    goal !== null &&
    transcriptInstruction !== null &&
    normalizeSubagentInlineText(transcriptInstruction).includes(goal);

  const footer: FooterKind =
    !active || transcriptAgentId === null
      ? null
      : canSendInput
        ? providerAgent === undefined
          ? "checking"
          : providerAgent.directInput === "available"
            ? "field"
            : providerAgent.directInput === "parentOnly"
              ? "parentOnly"
              : "unknown"
        : isClaudeAgent
          ? "claude"
          : null;
  // The thread runs on into the footer only when the footer is a control.
  const threadIntoFooter =
    footer === "field" ||
    ((footer === "parentOnly" || footer === "claude") && onMessageThroughParent !== undefined);
  const status = STATUS_WORD[item.status];

  return (
    <section
      className="flex size-full min-h-0 flex-col"
      aria-label={`${displayName} subagent inspector`}
      data-subagent-inspector="true"
    >
      <div className="flex min-h-9 shrink-0 items-center gap-1 px-2 pt-1.5">
        {dismissVariant === "back" ? (
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="shrink-0 gap-0.5 pr-1.5 pl-0.5 text-[12px] font-normal text-muted-foreground hover:text-foreground"
            aria-label="Back to agents"
            onClick={onClose}
          >
            <ChevronLeftIcon className="size-3.5 opacity-100" aria-hidden="true" />
            Agents
          </Button>
        ) : null}
        <SiblingNav siblings={siblings} currentId={item.agentThreadId} onSelect={onSelectSibling} />
        {dismissVariant === "close" ? (
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            className="shrink-0 text-muted-foreground hover:text-foreground"
            aria-label="Close subagent inspector"
            onClick={onClose}
          >
            <XIcon className="size-3.5 opacity-100" aria-hidden="true" />
          </Button>
        ) : null}
      </div>

      <div
        className="relative shrink-0 pt-1 pr-3 pb-3 pl-8"
        data-subagent-inspector-identity="true"
      >
        <span
          aria-hidden="true"
          className="absolute top-[26px] bottom-0 left-[13px] w-[2px] rounded-[1px] bg-muted-foreground"
        />
        <span className="absolute top-[7px] left-[7px] flex size-3.5 items-center justify-center text-muted-foreground">
          {agentProvider !== null || threadProviderInstanceId || threadProviderKind ? (
            <AgentProviderGlyph
              agentProvider={agentProvider}
              threadInstanceId={threadProviderInstanceId}
              threadDriverKind={threadProviderKind}
              className="size-3.5"
            />
          ) : (
            <BotIcon className="size-3.5" aria-hidden="true" />
          )}
        </span>
        <h2 className="truncate text-[13.5px] leading-5 font-semibold text-foreground">
          {displayName}
        </h2>
        <p
          className="mt-px text-[12px] leading-4 text-muted-foreground"
          data-subagent-inspector-meta="true"
        >
          <span
            className={cn("font-medium", status.className)}
            data-subagent-inspector-status="true"
          >
            {status.label}
          </span>
          {modelLabel ? ` · ${modelLabel}` : null}
          {item.reasoningEffort ? ` · ${item.reasoningEffort}` : null}
          {item.isBackgrounded ? " · in background" : null}
        </p>
        {parent ? (
          <p className="mt-px text-[12px] leading-4 text-muted-foreground">
            Started by{" "}
            {onOpenParent ? (
              <button
                type="button"
                className="rounded-sm text-foreground underline decoration-(--agent-line) underline-offset-2 outline-none hover:decoration-current focus-ring"
                onClick={() => onOpenParent(parent.agentThreadId)}
              >
                {parent.name}
              </button>
            ) : (
              <span className="text-foreground">{parent.name}</span>
            )}
          </p>
        ) : null}
        {goal && !goalShownInTranscript ? (
          <button
            type="button"
            className="mt-1.5 block w-full rounded-sm text-left text-[12px] leading-[17px] text-foreground outline-none focus-ring"
            aria-expanded={goalExpanded}
            onClick={() => setGoalExpanded((value) => !value)}
            data-subagent-inspector-goal="true"
          >
            <span className={cn("block", goalExpanded ? undefined : "line-clamp-2")}>{goal}</span>
          </button>
        ) : null}
        <AgentFacts item={item} active={active} nowMs={nowMs} />
      </div>

      <SubagentTranscript
        environmentId={environmentId}
        threadId={threadId}
        agentIds={transcriptAgentId === null ? [] : [transcriptAgentId]}
        follow={active}
        cwd={cwd}
        objective={goal}
        fallbackBody={item.liveBody}
        liveStep={active ? formatLiveAgentStep(item) : null}
        liveState={item.status === "waiting" ? "waiting" : "running"}
        terminalNotice={terminalNoticeFor(item)}
        activityEntries={activityEntries}
        onAgentResolved={handleAgentResolved}
        onInstructionResolved={handleInstructionResolved}
        threadFromAbove
        threadContinuesBelow={threadIntoFooter}
        scrollable
      />
      {footer === "field" && transcriptAgentId !== null ? (
        <SubagentInputComposer
          environmentId={environmentId}
          threadId={threadId}
          agentId={transcriptAgentId}
          agentName={displayName}
        />
      ) : footer === "parentOnly" || footer === "claude" ? (
        <div
          className="relative shrink-0 overflow-hidden pt-1.5 pr-3 pb-3 pl-8"
          data-subagent-input-parent-only="true"
        >
          <p
            className={cn(
              "text-[12px] leading-[17px] text-muted-foreground",
              onMessageThroughParent && "mb-2",
            )}
          >
            {footer === "claude"
              ? "Claude agents take messages through the agent that started them."
              : "This agent only accepts messages from its parent."}
          </p>
          {onMessageThroughParent ? (
            <ThreadEnd className="w-fit">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="text-[12px]"
                onClick={() => onMessageThroughParent(displayName)}
              >
                Message through parent
              </Button>
            </ThreadEnd>
          ) : null}
        </div>
      ) : footer === "unknown" ? (
        <p
          className="shrink-0 pt-1.5 pr-3 pb-3 pl-8 text-[12px] leading-[17px] text-muted-foreground"
          data-subagent-input-unknown="true"
        >
          Direct message availability could not be confirmed.
        </p>
      ) : footer === "checking" ? (
        <p
          className="shrink-0 pt-1.5 pr-3 pb-3 pl-8 text-[12px] leading-[17px] text-muted-foreground"
          data-subagent-input-checking="true"
        >
          Checking whether this agent accepts direct messages…
        </p>
      ) : null}
    </section>
  );
}

/**
 * Time, tokens, steps and changes from the provider's own counters, as one
 * quiet group. A column the provider never reported is left out rather than
 * shown as a dash.
 */
function AgentFacts({
  item,
  active,
  nowMs,
}: {
  item: SubagentProgressItem;
  active: boolean;
  nowMs: number;
}) {
  const telemetry = item.telemetry;
  const facts: Fact[] = [];
  // The provider's run time when it reports one; otherwise wall-clock since
  // the spawn, up to now while live or to the last update once settled.
  const wallClockMs = (active ? nowMs : Date.parse(item.updatedAt)) - Date.parse(item.createdAt);
  const durationMs =
    telemetry?.durationMs ?? (Number.isFinite(wallClockMs) ? Math.max(0, wallClockMs) : null);
  if (durationMs !== null) {
    facts.push({ label: "Time", value: formatSubagentDuration(durationMs) });
  }
  if (telemetry?.totalTokens != null) {
    facts.push({ label: "Tokens", value: formatContextWindowTokensCompact(telemetry.totalTokens) });
  }
  if (telemetry?.toolUses != null) {
    facts.push({ label: "Steps", value: telemetry.toolUses.toLocaleString() });
  }
  if (telemetry?.additions != null || telemetry?.deletions != null) {
    facts.push({
      label: "Changes",
      value: `+${(telemetry.additions ?? 0).toLocaleString()} −${(telemetry.deletions ?? 0).toLocaleString()}`,
    });
  }
  return <FactsGroup facts={facts} data-subagent-inspector-facts="true" />;
}

/** The sibling control the keyboard was on when the last switch happened. */
const carriedSiblingFocus: { key: string | null } = { key: null };

/** Stops sit 22px apart; past this many, or where they don't fit, the row
 *  turns into previous and next. */
const STOP_PITCH = 22;
const MAX_STOPS = 6;

/**
 * The current turn's agents as stops on a short thread, one node per agent in
 * its status, so a reader can step across without going back to the list.
 */
function SiblingNav({
  siblings,
  currentId,
  onSelect,
}: {
  siblings: ReadonlyArray<SubagentInspectorSibling> | undefined;
  currentId: string | null;
  onSelect: ((agentThreadId: string) => void) | undefined;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [available, setAvailable] = useState<number | null>(null);
  const count = siblings?.length ?? 0;
  const shown = count > 1 && onSelect !== undefined;

  // Focus that was on a stop or on previous/next before the switch lands on the
  // same control here (or the other arrow, once this one is disabled).
  useLayoutEffect(() => {
    const focusKey = carriedSiblingFocus.key;
    const element = containerRef.current;
    if (focusKey === null || !element) {
      return;
    }
    // A frame later: the key press that made the switch is still being
    // handled, and focusing now would let the same press activate this button.
    const frame = requestAnimationFrame(() => {
      carriedSiblingFocus.key = null;
      const controls = [
        ...element.querySelectorAll<HTMLButtonElement>("button[data-sibling-focus]"),
      ].filter((control) => !control.disabled);
      const target =
        controls.find((control) => control.dataset.siblingFocus === focusKey) ?? controls[0];
      target?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useLayoutEffect(() => {
    const element = containerRef.current;
    if (!shown || !element) {
      return;
    }
    setAvailable(element.clientWidth);
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(() => setAvailable(element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, [shown]);

  if (!shown || siblings === undefined) {
    return <div className="min-w-0 flex-1" />;
  }
  const index = siblings.findIndex((sibling) => sibling.agentThreadId === currentId);
  const stopsWidth = count * STOP_PITCH;
  const compact = count > MAX_STOPS || (available !== null && stopsWidth > available);
  const select = (agentThreadId: string) => {
    if (agentThreadId === currentId) {
      return;
    }
    // The switch remounts the inspector, focused button and all; note which
    // control the keyboard was on so the new one can take it back.
    const active = document.activeElement;
    carriedSiblingFocus.key =
      active instanceof HTMLElement && containerRef.current?.contains(active)
        ? (active.dataset.siblingFocus ?? null)
        : null;
    onSelect(agentThreadId);
  };

  return (
    <div ref={containerRef} className="flex min-w-0 flex-1 justify-end">
      {compact ? (
        index === -1 ? null : (
          <div className="flex items-center gap-0.5" data-subagent-sibling-pager="true">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground hover:text-foreground"
              aria-label="Previous agent"
              data-sibling-focus="previous"
              disabled={index <= 0}
              onClick={() => {
                const previous = siblings[index - 1];
                if (previous) select(previous.agentThreadId);
              }}
            >
              <ChevronLeftIcon className="size-3.5 opacity-100" aria-hidden="true" />
            </Button>
            <span className="text-[12px] leading-4 text-muted-foreground tabular-nums">
              {index + 1} of {count}
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="text-muted-foreground hover:text-foreground"
              aria-label="Next agent"
              data-sibling-focus="next"
              disabled={index >= count - 1}
              onClick={() => {
                const next = siblings[index + 1];
                if (next) select(next.agentThreadId);
              }}
            >
              <ChevronRightIcon className="size-3.5 opacity-100" aria-hidden="true" />
            </Button>
          </div>
        )
      ) : (
        <SiblingStops siblings={siblings} currentId={currentId} onSelect={select} />
      )}
    </div>
  );
}

function SiblingStops({
  siblings,
  currentId,
  onSelect,
}: {
  siblings: ReadonlyArray<SubagentInspectorSibling>;
  currentId: string | null;
  onSelect: (agentThreadId: string) => void;
}) {
  const drawing = layoutStops({
    states: siblings.map((sibling) => sibling.state),
    pitch: STOP_PITCH,
    y: 12,
    startX: STOP_PITCH / 2,
    size: "row",
  });
  return (
    <div
      role="group"
      aria-label="Agents in this turn"
      className="relative h-6 shrink-0"
      style={{ width: drawing.width }}
      data-subagent-sibling-stops="true"
    >
      {/* The buttons sit under the drawing: a hover fill shows behind the node
          rather than over it. */}
      {siblings.map((sibling, index) => {
        const current = sibling.agentThreadId === currentId;
        return (
          <TooltipWrapper key={sibling.agentThreadId} tooltip={sibling.name} side="bottom">
            <button
              type="button"
              className="absolute top-px size-[22px] rounded-full outline-none hover:bg-accent focus-ring"
              style={{ left: (drawing.xs[index] ?? 0) - STOP_PITCH / 2 }}
              aria-label={`${sibling.name}, ${STOP_STATE_WORD[sibling.state]}`}
              aria-current={current ? "true" : undefined}
              data-sibling-focus={`stop:${sibling.agentThreadId}`}
              onClick={() => onSelect(sibling.agentThreadId)}
              data-subagent-sibling-stop={sibling.agentThreadId}
            >
              {current ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-1/2 left-1/2 size-[22px] -translate-1/2 rounded-full shadow-[inset_0_0_0_1.5px_var(--foreground)]"
                />
              ) : null}
            </button>
          </TooltipWrapper>
        );
      })}
      <StrandArt drawing={drawing} width={drawing.width} />
    </div>
  );
}

/**
 * The one control at the end of a live agent's thread: a field straight to
 * the agent. Enter sends, Shift+Enter breaks a line. The reply lands in the
 * transcript above like any other turn, so there is nothing else to show here
 * but a failure. The text is kept per agent (subagentDrafts.ts), so a switch
 * to a sibling and back finds it where it was.
 */
function SubagentInputComposer({
  environmentId,
  threadId,
  agentId,
  agentName,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  agentId: string;
  agentName: string;
}) {
  const draftKey = subagentDraftKey(environmentId, threadId, agentId);
  const text = useSyncExternalStore(subscribeSubagentDrafts, () => getSubagentDraft(draftKey));
  const sending = useSyncExternalStore(subscribeSubagentDrafts, () =>
    isSubagentSendPending(draftKey),
  );
  const [error, setError] = useState<string | null>(null);
  const trimmed = text.trim();

  const submit = useCallback(async () => {
    if (trimmed.length === 0 || isSubagentSendPending(draftKey)) {
      return;
    }
    beginSubagentSend(draftKey, text);
    setError(null);
    let delivered = false;
    try {
      await sendSubagentInput({ environmentId, threadId, agentId, text: trimmed });
      delivered = true;
    } catch (cause) {
      setError(cause instanceof Error && cause.message ? cause.message : "Could not send.");
    } finally {
      finishSubagentSend(draftKey, delivered);
    }
  }, [agentId, draftKey, environmentId, text, threadId, trimmed]);

  return (
    <form
      className="relative shrink-0 overflow-hidden pt-1.5 pr-3 pb-3 pl-8"
      data-subagent-input-composer="true"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <ThreadEnd>
        <div className="flex min-h-8 items-end gap-1.5 rounded-lg bg-field py-1 pr-1 pl-2.5 shadow-(--field-shadow) focus-ring-within">
          <textarea
            aria-label="Message this agent"
            className="max-h-32 min-h-6 flex-1 resize-none bg-transparent py-[3px] text-[13px] leading-[18px] text-foreground outline-none field-sizing-content disabled:opacity-64"
            disabled={sending}
            onChange={(event) => setSubagentDraft(draftKey, event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey) {
                event.preventDefault();
                void submit();
              }
            }}
            placeholder={`Message ${agentName}`}
            rows={1}
            value={text}
          />
          <Button
            type="submit"
            size="icon-xs"
            variant="default"
            aria-label="Send"
            disabled={trimmed.length === 0 || sending}
            className="shrink-0"
          >
            <ArrowUpIcon className="size-3.5 opacity-100" aria-hidden="true" />
          </Button>
        </div>
      </ThreadEnd>
      {error ? (
        <p className="mt-1.5 text-[12px] leading-4 text-destructive-foreground" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
