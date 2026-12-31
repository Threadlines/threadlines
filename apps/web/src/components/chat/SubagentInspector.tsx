import type {
  EnvironmentId,
  ProviderInstanceId,
  ProviderSubagentTranscriptResult,
  ThreadId,
} from "@threadlines/contracts";
import {
  ArrowUpIcon,
  BotIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ChevronsUpDownIcon,
  XIcon,
} from "lucide-react";
import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";

import { composerSendShortcutsEnabled } from "../../composerSendShortcuts";
import { useRelativeTimeTick } from "../../hooks/useRelativeTimeTick";
import { formatContextWindowTokensCompact } from "../../lib/contextWindow";
import { useServerProviders } from "../../rpc/serverState";
import {
  formatSubagentKind,
  formatSubagentListName,
  formatSubagentTaskName,
  isActiveSubagentStatus,
  type SubagentProgressItem,
  type WorkLogEntry,
} from "../../session-logic";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { AgentStatusDot, RowLeadSlot, type AgentStatusKind } from "./AgentStatusPrimitives";
import { FactsGroup, type Fact } from "./FactsGroup";
import { AgentProviderGlyph } from "./ProviderInstanceIcon";
import { SubagentTranscript } from "./SubagentTranscript";
import { formatLiveAgentStep, resolveSubagentProvider } from "./agentsPanel.logic";
import {
  beginSubagentSend,
  finishSubagentSend,
  getSubagentDraft,
  isSubagentSendPending,
  setSubagentDraft,
  subscribeSubagentDrafts,
  subagentDraftKey,
} from "./subagentDrafts";
import { formatSubagentDuration, resolveSubagentModelLabel } from "./subagentMeta";
import { sendSubagentInput } from "./subagentTranscriptClient";
import { normalizeSubagentInlineText, type SubagentDisplayDetails } from "./threadActivity";

export interface SubagentInspectorSibling {
  readonly agentThreadId: string;
  readonly name: string;
  readonly status: AgentStatusKind;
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

/** How a sibling's status reads in the menu's accessible name. */
const SIBLING_STATE_WORD: Record<AgentStatusKind, string> = {
  running: "running",
  waiting: "needs you",
  retrying: "retrying",
  failed: "failed",
  stopped: "stopped",
  completed: "done",
  queued: "queued",
};

/** The terminal notice at the end of a settled agent's transcript. */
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
  const displayName = formatSubagentListName(item);
  // A title that is the whole task leaves nothing under it to say again.
  const titleIsTask = displayName === formatSubagentTaskName(item.objective);
  const kind = formatSubagentKind(item);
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
  const status = STATUS_WORD[item.status];

  const goalFooter =
    goal && !titleIsTask && !goalShownInTranscript ? (
      <div>
        <span className="block text-[11px] leading-[14px] text-muted-foreground select-none">
          Goal
        </span>
        <button
          type="button"
          className="mt-0.5 block w-full rounded-sm text-left text-[12px] leading-[17px] text-foreground outline-none focus-ring"
          aria-expanded={goalExpanded}
          onClick={() => setGoalExpanded((value) => !value)}
          data-subagent-inspector-goal="true"
        >
          <span className={cn("block", goalExpanded ? undefined : "line-clamp-2")}>{goal}</span>
        </button>
      </div>
    ) : undefined;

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

      <div className="shrink-0 px-3 pt-0.5 pb-2.5" data-subagent-inspector-identity="true">
        <div className="flex min-w-0 items-start gap-[7px]">
          <span className="mt-[3px] flex size-3.5 shrink-0 items-center justify-center text-muted-foreground">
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
          <h2 className="line-clamp-3 min-w-0 text-[14px] leading-5 font-semibold tracking-[-0.01em] text-foreground">
            {displayName}
          </h2>
        </div>
        <p
          className="mt-0.5 text-[12px] leading-4 text-muted-foreground"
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
          {kind ? ` · ${kind}` : null}
          {item.isBackgrounded ? " · background" : null}
        </p>
        {parent ? (
          <p className="mt-0.5 text-[12px] leading-4 text-muted-foreground">
            Started by{" "}
            {onOpenParent ? (
              <button
                type="button"
                className="rounded-sm text-foreground underline decoration-border underline-offset-2 outline-none hover:decoration-current focus-ring"
                onClick={() => onOpenParent(parent.agentThreadId)}
              >
                {parent.name}
              </button>
            ) : (
              <span className="text-foreground">{parent.name}</span>
            )}
          </p>
        ) : null}
        <AgentFacts item={item} active={active} nowMs={nowMs} footer={goalFooter} />
      </div>

      <SubagentTranscript
        environmentId={environmentId}
        threadId={threadId}
        agentIds={transcriptAgentId === null ? [] : [transcriptAgentId]}
        follow={active}
        cwd={cwd}
        objective={titleIsTask ? null : goal}
        fallbackBody={item.liveBody}
        liveStep={active ? formatLiveAgentStep(item) : null}
        liveState={item.status === "waiting" ? "waiting" : "running"}
        terminalNotice={terminalNoticeFor(item)}
        activityEntries={activityEntries}
        onAgentResolved={handleAgentResolved}
        onInstructionResolved={handleInstructionResolved}
        scrollable
      />

      {footer === "field" && transcriptAgentId !== null ? (
        <SubagentInputComposer
          environmentId={environmentId}
          threadId={threadId}
          agentId={transcriptAgentId}
        />
      ) : footer === "parentOnly" || footer === "claude" ? (
        <div
          className="shrink-0 border-t border-border px-3 pt-2 pb-3"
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
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="text-[12px]"
              onClick={() => onMessageThroughParent(displayName)}
            >
              Message through parent
            </Button>
          ) : null}
        </div>
      ) : footer === "unknown" ? (
        <p
          className="shrink-0 border-t border-border px-3 pt-2 pb-3 text-[12px] leading-[17px] text-muted-foreground"
          data-subagent-input-unknown="true"
        >
          Direct message availability could not be confirmed.
        </p>
      ) : footer === "checking" ? (
        <p
          className="shrink-0 border-t border-border px-3 pt-2 pb-3 text-[12px] leading-[17px] text-muted-foreground"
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
  footer,
}: {
  item: SubagentProgressItem;
  active: boolean;
  nowMs: number;
  footer?: React.ReactNode;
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
  return <FactsGroup facts={facts} footer={footer} data-subagent-inspector-facts="true" />;
}

/** The sibling control the keyboard was on when the last switch happened. */
const carriedSiblingFocus: { key: string | null } = { key: null };

/**
 * Named dropdown switcher plus previous/next steppers for the current turn's
 * agents. Replaces unlabeled dots so you can jump straight to any sibling by
 * name without going back to the list.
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
  const count = siblings?.length ?? 0;
  const shown = count > 1 && onSelect !== undefined;

  // Focus that was on previous/next or the picker before the switch lands on
  // the same control here (or the other arrow, once this one is disabled).
  useLayoutEffect(() => {
    const focusKey = carriedSiblingFocus.key;
    const element = containerRef.current;
    if (focusKey === null || !element) {
      return;
    }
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

  if (!shown || siblings === undefined) {
    return <div className="min-w-0 flex-1" />;
  }
  const index = siblings.findIndex((sibling) => sibling.agentThreadId === currentId);
  if (index === -1) {
    return <div className="min-w-0 flex-1" />;
  }
  const current = siblings[index];
  const select = (agentThreadId: string) => {
    if (agentThreadId === currentId) {
      return;
    }
    const active = document.activeElement;
    carriedSiblingFocus.key =
      active instanceof HTMLElement && containerRef.current?.contains(active)
        ? (active.dataset.siblingFocus ?? null)
        : null;
    onSelect(agentThreadId);
  };

  return (
    <div
      ref={containerRef}
      className="flex min-w-0 flex-1 items-center justify-end gap-0.5"
      data-subagent-sibling-nav="true"
    >
      <Menu>
        <MenuTrigger
          render={
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="gap-1.5 px-1.5 text-[12px] font-medium text-foreground"
              aria-label={`Switch agent (${index + 1} of ${count})`}
              data-subagent-sibling-menu="true"
            />
          }
        >
          {current ? <AgentStatusDot status={current.status} halo={false} /> : null}
          <span className="font-mono text-[11.5px] tabular-nums">
            {index + 1} of {count}
          </span>
          <ChevronsUpDownIcon
            className="size-3 text-muted-foreground opacity-100"
            aria-hidden="true"
          />
        </MenuTrigger>
        <MenuPopup align="end" className="w-60">
          {siblings.map((sibling) => {
            const isCurrent = sibling.agentThreadId === currentId;
            return (
              <MenuItem
                key={sibling.agentThreadId}
                className={cn("gap-2 text-[12px]", isCurrent && "bg-sidebar-accent font-medium")}
                aria-label={`${sibling.name}, ${SIBLING_STATE_WORD[sibling.status]}`}
                onClick={() => select(sibling.agentThreadId)}
              >
                <RowLeadSlot>
                  <AgentStatusDot status={sibling.status} halo={false} />
                </RowLeadSlot>
                <span className="min-w-0 flex-1 truncate">{sibling.name}</span>
              </MenuItem>
            );
          })}
        </MenuPopup>
      </Menu>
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
  );
}

/**
 * Direct message input for a live Codex subagent. Drafts are kept per
 * agent (subagentDrafts.ts) so switching siblings preserves unsent text.
 */
function SubagentInputComposer({
  environmentId,
  threadId,
  agentId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  agentId: string;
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
      className="shrink-0 border-t border-border px-3 pt-2 pb-3"
      data-subagent-input-composer="true"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="flex min-h-8 items-end gap-1.5 rounded-lg bg-field py-1 pr-1 pl-2.5 shadow-(--field-shadow) focus-ring-within">
        <textarea
          aria-label="Message this agent"
          className="max-h-32 min-h-6 flex-1 resize-none bg-transparent py-[3px] text-[12.5px] leading-[18px] text-foreground outline-none field-sizing-content disabled:opacity-64"
          disabled={sending}
          onChange={(event) => setSubagentDraft(draftKey, event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && composerSendShortcutsEnabled()) {
              event.preventDefault();
              void submit();
            }
          }}
          placeholder="Message this agent"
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
      {error ? (
        <p className="mt-1.5 text-[12px] leading-4 text-destructive-foreground" role="alert">
          {error}
        </p>
      ) : null}
    </form>
  );
}
