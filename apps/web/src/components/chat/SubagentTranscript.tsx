import {
  type EnvironmentId,
  type ProviderSubagentTranscriptEntry,
  type ProviderSubagentTranscriptResult,
  type ThreadId,
  type TimestampFormat,
} from "@threadlines/contracts";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useSettings } from "../../hooks/useSettings";
import type { WorkLogEntry } from "../../session-logic";
import { formatShortTimestamp } from "../../timestampFormat";
import { cn } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { ActivityGroup } from "./ActivityGroup";
import { isHollowNode, strandNodeRadius, type StrandNodeState } from "./agentsStrandGeometry";
import { StrandNodeShape } from "./StrandArt";
import { readSubagentTranscriptPage } from "./subagentTranscriptClient";
import {
  buildSubagentTranscriptView,
  buildSubagentTranscriptActivityRun,
  foldedToolRunIds,
  groupSubagentTranscriptSteps,
  isSameSubagentTranscriptItem,
  resolveSubagentTranscriptInstruction,
  shouldShowSubagentLiveTail,
  splitSubagentTranscriptLead,
  type SubagentTranscriptInstruction,
  type SubagentTranscriptProseItem,
  type SubagentTranscriptViewItem,
} from "./SubagentTranscript.logic";

const TRANSCRIPT_PAGE_SIZE = 60;
const LIVE_REFRESH_INTERVAL_MS = 1_000;
const EMPTY_WORK_ENTRIES: ReadonlyArray<WorkLogEntry> = [];
/** Generous enough that ordinary momentum scrolling near the end keeps
 *  following, small enough that a deliberate scroll up releases. */
const BOTTOM_STICK_THRESHOLD_PX = 48;

interface SubagentTranscriptSection {
  readonly agentId: string;
  readonly result: ProviderSubagentTranscriptResult;
  /** The transcript's first record, read separately when the loaded page
   *  starts past it. Null once read and found to be no instruction; undefined
   *  while unknown. */
  readonly firstEntry?: ProviderSubagentTranscriptEntry | null;
}

type SubagentTranscriptFetchState =
  | { readonly status: "loading" }
  | { readonly status: "error"; readonly message: string }
  | { readonly status: "loaded"; readonly sections: ReadonlyArray<SubagentTranscriptSection> };

/** Reads one page of an agent's transcript. `cursor` only reaches readers of
 *  providers that page by cursor. */
export type SubagentTranscriptPageReader = (input: {
  readonly agentId: string;
  readonly limit?: number;
  readonly offset?: number;
  readonly cursor?: string;
  readonly fromEnd?: boolean;
}) => Promise<ProviderSubagentTranscriptResult>;

interface SubagentTranscriptProps {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  agentIds: ReadonlyArray<string>;
  /** Where pages come from. Absent: the thread's subagent transcripts. A
   *  workflow's agents are read from their run's own folder instead. */
  readPage?: SubagentTranscriptPageReader | undefined;
  follow?: boolean;
  scrollable?: boolean;
  /** Working directory used to resolve file references in agent prose. */
  cwd?: string | undefined;
  /** The prompt the agent was spawned with, shown as the instruction when the
   *  transcript itself has no leading message (a forked Codex child's stored
   *  history starts at its first real turn). */
  objective?: string | null | undefined;
  /** Shown when the provider has no transcript yet, so a just-spawned agent
   *  still says something useful. */
  fallbackBody?: string | null;
  /** What a live agent is doing right now, for the line under its steps. */
  liveStep?: string | null | undefined;
  /** Whether the live step is working or waiting on the user, for its node. */
  liveState?: "running" | "waiting" | undefined;
  /** How the run ended, shown as the thread's last stop after the provider
   *  transcript. `tone` picks the node: a ring with a bar for stopped, red for
   *  failed, a plain ring for an agent that reported back. */
  terminalNotice?: {
    readonly label: string;
    readonly createdAt: string | null;
    readonly tone?: "stopped" | "failed" | "completed" | undefined;
  } | null;
  /** The thread comes in from a block above (the agent's identity), so it
   *  starts at the top edge rather than at the first stop. */
  threadFromAbove?: boolean | undefined;
  /** The thread runs on past the last stop into a control below (the message
   *  field), so it reaches the bottom edge rather than ending at a node. */
  threadContinuesBelow?: boolean | undefined;
  /** Child-owned work from the parent activity projection. Codex code-mode
   *  calls currently live here even when `thread/read` omits them. */
  activityEntries?: ReadonlyArray<WorkLogEntry> | undefined;
  /** Reports the provider's own record of the agent (its id, type and model),
   *  which the spawning tool call does not always carry. */
  onAgentResolved?: (agent: ProviderSubagentTranscriptResult["agent"]) => void;
  /** Reports the text the instruction block above the thread is showing, so the
   *  header can drop its own copy of it rather than say it twice. */
  onInstructionResolved?: (text: string | null) => void;
  className?: string;
}

function transcriptPageOffset(result: ProviderSubagentTranscriptResult): number | null {
  return result.offset ?? null;
}

function transcriptPageTotal(result: ProviderSubagentTranscriptResult): number | null {
  return result.totalEntries ?? null;
}

function mergeTranscriptPages(
  current: ProviderSubagentTranscriptResult,
  incoming: ProviderSubagentTranscriptResult,
  direction: "refresh" | "earlier" = "refresh",
): ProviderSubagentTranscriptResult {
  const currentOffset = transcriptPageOffset(current);
  const incomingOffset = transcriptPageOffset(incoming);
  if (currentOffset === null || incomingOffset === null) {
    const hasStableIds = [...current.entries, ...incoming.entries].every(
      (entry) => entry.id !== undefined,
    );
    if (!hasStableIds) {
      return incoming;
    }
    // A normal live refresh replaces its bounded newest-page window. Once the
    // user has loaded earlier pages, the current window is larger and must be
    // retained while overlapping newest items are refreshed in place.
    if (direction === "refresh" && current.entries.length <= incoming.entries.length) {
      return incoming;
    }

    const orderedEntries =
      direction === "earlier"
        ? [...incoming.entries, ...current.entries]
        : [...current.entries, ...incoming.entries];
    const entriesById = new Map<string, ProviderSubagentTranscriptEntry>();
    for (const entry of orderedEntries) {
      entriesById.set(entry.id!, entry);
    }
    const nextCursor = direction === "earlier" ? incoming.nextCursor : current.nextCursor;
    return {
      entries: [...entriesById.values()],
      truncated: nextCursor !== undefined,
      ...((current.agent ?? incoming.agent) ? { agent: current.agent ?? incoming.agent } : {}),
      ...(nextCursor !== undefined ? { nextCursor } : {}),
    };
  }

  const currentEnd = currentOffset + current.entries.length;
  const incomingEnd = incomingOffset + incoming.entries.length;
  if (incomingOffset > currentEnd || currentOffset > incomingEnd) {
    return incoming;
  }

  const offset = Math.min(currentOffset, incomingOffset);
  const end = Math.max(currentEnd, incomingEnd);
  const entries: Array<ProviderSubagentTranscriptEntry | undefined> = Array.from({
    length: end - offset,
  });
  current.entries.forEach((entry, index) => {
    entries[currentOffset - offset + index] = entry;
  });
  incoming.entries.forEach((entry, index) => {
    entries[incomingOffset - offset + index] = entry;
  });
  if (entries.some((entry) => entry === undefined)) {
    return incoming;
  }

  const totalEntries = Math.max(
    transcriptPageTotal(current) ?? currentEnd,
    transcriptPageTotal(incoming) ?? incomingEnd,
  );
  return {
    entries: entries as ProviderSubagentTranscriptEntry[],
    truncated: offset > 0 || end < totalEntries,
    ...((current.agent ?? incoming.agent) ? { agent: current.agent ?? incoming.agent } : {}),
    offset,
    totalEntries,
  };
}

function mergeTranscriptSections(
  current: ReadonlyArray<SubagentTranscriptSection>,
  incoming: ReadonlyArray<SubagentTranscriptSection>,
): ReadonlyArray<SubagentTranscriptSection> {
  const currentByAgentId = new Map(current.map((section) => [section.agentId, section]));
  return incoming.map((section) => {
    const existing = currentByAgentId.get(section.agentId);
    if (!existing) {
      return section;
    }
    const firstEntry = section.firstEntry ?? existing.firstEntry;
    return {
      ...section,
      result: mergeTranscriptPages(existing.result, section.result),
      ...(firstEntry !== undefined ? { firstEntry } : {}),
    };
  });
}

function transcriptRevision(sections: ReadonlyArray<SubagentTranscriptSection>): string {
  return sections
    .map((section) => {
      const lastEntry = section.result.entries.at(-1);
      return [
        section.agentId,
        section.result.offset ?? 0,
        section.result.totalEntries ?? section.result.entries.length,
        section.result.nextCursor ?? "",
        lastEntry?.id ?? "",
        lastEntry?.role ?? "",
        lastEntry?.text ?? "",
        lastEntry?.outputPreview ?? "",
        lastEntry?.toolUses.map((toolUse) => `${toolUse.name}:${toolUse.summary}`).join("|") ?? "",
      ].join("\u0000");
    })
    .join("\u0001");
}

/** Lazily reads the provider-owned, read-only conversation for one or more
 * spawned agents. The server validates that every agent belongs to threadId. */
export function SubagentTranscript({
  environmentId,
  threadId,
  agentIds,
  readPage,
  follow = false,
  scrollable = false,
  cwd,
  objective,
  fallbackBody = null,
  liveStep = null,
  liveState = "running",
  terminalNotice = null,
  threadFromAbove = false,
  threadContinuesBelow = false,
  activityEntries = EMPTY_WORK_ENTRIES,
  onAgentResolved,
  onInstructionResolved,
  className,
}: SubagentTranscriptProps) {
  const [state, setState] = useState<SubagentTranscriptFetchState>({ status: "loading" });
  const [loadingEarlierAgentId, setLoadingEarlierAgentId] = useState<string | null>(null);
  const [earlierLoadError, setEarlierLoadError] = useState<string | null>(null);
  const [hasUnseenUpdates, setHasUnseenUpdates] = useState(false);
  const scrollElementRef = useRef<HTMLDivElement | null>(null);
  const contentElementRef = useRef<HTMLDivElement | null>(null);
  const sticksToBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  const previousRevisionRef = useRef<string | null>(null);
  const prependScrollHeightRef = useRef<number | null>(null);
  const agentIdsKey = agentIds.join("\u0000");
  // The reader is read through a ref so a caller's inline function never
  // restarts the loading effects below.
  const readPageRef = useRef(readPage);
  readPageRef.current = readPage;
  const readTranscriptPage = useCallback<SubagentTranscriptPageReader>(
    (page) =>
      readPageRef.current
        ? readPageRef.current(page)
        : readSubagentTranscriptPage({ environmentId, threadId, ...page }),
    [environmentId, threadId],
  );

  useEffect(() => {
    const requestedAgentIds = agentIdsKey.split("\u0000").filter((agentId) => agentId.length > 0);
    let cancelled = false;
    let refreshTimeoutId: ReturnType<typeof setTimeout> | null = null;
    setState({ status: "loading" });

    // The spawn prompt is the transcript's first record, which the newest page
    // stops short of on any agent that has done real work. It never changes, so
    // it is read once per agent and then rides along on every refresh.
    const firstEntries = new Map<string, ProviderSubagentTranscriptEntry | null>();
    const readFirstEntry = async (
      agentId: string,
      result: ProviderSubagentTranscriptResult,
    ): Promise<ProviderSubagentTranscriptEntry | null | undefined> => {
      const known = firstEntries.get(agentId);
      if (known !== undefined) {
        return known;
      }
      // Cursor-only providers carry no offset and no leading message to read.
      if (result.offset === undefined || result.offset === 0) {
        return undefined;
      }
      try {
        const firstPage = await readTranscriptPage({
          agentId,
          offset: 0,
          limit: 1,
        });
        const firstEntry = firstPage.offset === 0 ? (firstPage.entries[0] ?? null) : null;
        firstEntries.set(agentId, firstEntry);
        return firstEntry;
      } catch {
        // The thread itself loaded; a missing prompt is not worth blanking it.
        // Left unknown, the next refresh tries again.
        return undefined;
      }
    };

    const readLatestSections = async (): Promise<ReadonlyArray<SubagentTranscriptSection>> => {
      return await Promise.all(
        requestedAgentIds.map(async (agentId): Promise<SubagentTranscriptSection> => {
          const result = await readTranscriptPage({
            agentId,
            limit: TRANSCRIPT_PAGE_SIZE,
            fromEnd: true,
          });
          const firstEntry = await readFirstEntry(agentId, result);
          return { agentId, result, ...(firstEntry !== undefined ? { firstEntry } : {}) };
        }),
      );
    };

    const scheduleRefresh = () => {
      if (!follow || cancelled) {
        return;
      }
      refreshTimeoutId = setTimeout(() => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          scheduleRefresh();
          return;
        }
        void readLatestSections()
          .then((sections) => {
            if (cancelled) {
              return;
            }
            setState((current) =>
              current.status === "loaded"
                ? {
                    status: "loaded",
                    sections: mergeTranscriptSections(current.sections, sections),
                  }
                : { status: "loaded", sections },
            );
          })
          .catch((cause: unknown) => {
            if (!cancelled) {
              setState((current) =>
                current.status === "loaded"
                  ? current
                  : {
                      status: "error",
                      message:
                        cause instanceof Error && cause.message.trim().length > 0
                          ? cause.message
                          : "Failed to load the subagent transcript.",
                    },
              );
            }
          })
          .finally(scheduleRefresh);
      }, LIVE_REFRESH_INTERVAL_MS);
    };

    void (async () => {
      try {
        const sections = await readLatestSections();
        if (!cancelled) {
          setState({ status: "loaded", sections });
        }
      } catch (cause) {
        if (!cancelled) {
          setState({
            status: "error",
            message:
              cause instanceof Error && cause.message.trim().length > 0
                ? cause.message
                : "Failed to load the subagent transcript.",
          });
        }
      } finally {
        scheduleRefresh();
      }
    })();
    return () => {
      cancelled = true;
      if (refreshTimeoutId !== null) {
        clearTimeout(refreshTimeoutId);
      }
    };
  }, [agentIdsKey, follow, readTranscriptPage]);

  const revision = useMemo(() => {
    const transcript =
      state.status === "loaded" ? transcriptRevision(state.sections) : state.status;
    return `${transcript}\u0000${terminalNotice?.label ?? ""}\u0000${terminalNotice?.createdAt ?? ""}`;
  }, [state, terminalNotice]);

  /** Per-section view state, built once so the instruction the panel renders is
   *  the same one it reports to the header. */
  const sectionViews = useMemo(() => {
    if (state.status !== "loaded") {
      return [];
    }
    return state.sections.map((section, sectionIndex) => {
      const items = buildSubagentTranscriptView(section.result.entries, section.result.offset ?? 0);
      const atTranscriptStart =
        section.result.nextCursor === undefined && (section.result.offset ?? 0) === 0;
      const { lead, steps } = splitSubagentTranscriptLead(
        items,
        atTranscriptStart,
        section.firstEntry,
      );
      const activityRun =
        sectionIndex === 0 ? buildSubagentTranscriptActivityRun(activityEntries, items) : null;
      const groupedSteps = groupSubagentTranscriptSteps(steps);
      return {
        agentId: section.agentId,
        result: section.result,
        items,
        groupedSteps,
        foldedRuns: foldedToolRunIds(groupedSteps),
        activityRun,
        // Only the first section can stand in the objective: the prop describes
        // one agent, and repeating it under each of several sections would
        // claim it as every agent's instruction.
        instruction: resolveSubagentTranscriptInstruction(
          lead,
          sectionIndex === 0 ? objective : null,
        ),
      };
    });
  }, [activityEntries, objective, state]);

  const leadInstructionText = sectionViews[0]?.instruction?.text ?? null;
  useEffect(() => {
    onInstructionResolved?.(leadInstructionText);
  }, [leadInstructionText, onInstructionResolved]);

  const resolvedAgent = state.status === "loaded" ? state.sections[0]?.result.agent : undefined;
  const reportedAgentRef = useRef<string | null>(null);
  useEffect(() => {
    const serialized = resolvedAgent ? JSON.stringify(resolvedAgent) : null;
    if (serialized === reportedAgentRef.current) {
      return;
    }
    reportedAgentRef.current = serialized;
    onAgentResolved?.(resolvedAgent);
  }, [onAgentResolved, resolvedAgent]);

  useLayoutEffect(() => {
    if (!scrollable) {
      return;
    }
    const element = scrollElementRef.current;
    if (!element) {
      return;
    }
    const previousRevision = previousRevisionRef.current;
    previousRevisionRef.current = revision;
    if (prependScrollHeightRef.current !== null) {
      element.scrollTop += element.scrollHeight - prependScrollHeightRef.current;
      prependScrollHeightRef.current = null;
    } else if (sticksToBottomRef.current) {
      element.scrollTop = element.scrollHeight;
      setHasUnseenUpdates(false);
    } else if (previousRevision !== null && previousRevision !== revision) {
      setHasUnseenUpdates(true);
    }
  }, [revision, scrollable]);

  useEffect(() => {
    const element = scrollElementRef.current;
    const content = contentElementRef.current;
    if (!scrollable || !element || !content || typeof ResizeObserver === "undefined") {
      return;
    }
    // Markdown blocks highlight asynchronously, so the transcript keeps growing
    // after a refresh renders. Re-pin on every growth rather than once.
    const observer = new ResizeObserver(() => {
      if (sticksToBottomRef.current) {
        element.scrollTop = element.scrollHeight;
      }
    });
    observer.observe(content);
    return () => observer.disconnect();
  }, [scrollable]);

  const handleTranscriptScroll = useCallback(() => {
    const element = scrollElementRef.current;
    if (!element) {
      return;
    }
    const previousTop = lastScrollTopRef.current;
    lastScrollTopRef.current = element.scrollTop;
    const atBottom =
      element.scrollHeight - element.scrollTop - element.clientHeight <= BOTTOM_STICK_THRESHOLD_PX;
    // Reading back through the transcript releases the follow; returning to the
    // end resumes it. Anything else would yank the reader around mid-scroll.
    if (atBottom) {
      sticksToBottomRef.current = true;
      setHasUnseenUpdates(false);
    } else if (element.scrollTop < previousTop - 1) {
      sticksToBottomRef.current = false;
    }
  }, []);

  const jumpToLatest = useCallback(() => {
    const element = scrollElementRef.current;
    if (!element) {
      return;
    }
    sticksToBottomRef.current = true;
    element.scrollTo({ top: element.scrollHeight, behavior: "smooth" });
    setHasUnseenUpdates(false);
  }, []);

  const loadEarlier = useCallback(
    async (agentId: string, result: ProviderSubagentTranscriptResult) => {
      const currentOffset = transcriptPageOffset(result);
      const cursor = result.nextCursor;
      if (
        (cursor === undefined && (currentOffset === null || currentOffset === 0)) ||
        loadingEarlierAgentId !== null
      ) {
        return;
      }
      const offset =
        currentOffset === null ? undefined : Math.max(0, currentOffset - TRANSCRIPT_PAGE_SIZE);
      prependScrollHeightRef.current = scrollElementRef.current?.scrollHeight ?? null;
      setLoadingEarlierAgentId(agentId);
      setEarlierLoadError(null);
      try {
        const earlierResult = await readTranscriptPage({
          agentId,
          ...(cursor !== undefined ? { cursor, limit: TRANSCRIPT_PAGE_SIZE } : {}),
          ...(cursor === undefined && offset !== undefined && currentOffset !== null
            ? { offset, limit: currentOffset - offset }
            : {}),
        });
        setState((current) =>
          current.status !== "loaded"
            ? current
            : {
                status: "loaded",
                sections: current.sections.map((section) =>
                  section.agentId === agentId
                    ? {
                        ...section,
                        result: mergeTranscriptPages(section.result, earlierResult, "earlier"),
                      }
                    : section,
                ),
              },
        );
      } catch (cause) {
        prependScrollHeightRef.current = null;
        setEarlierLoadError(
          cause instanceof Error && cause.message.trim().length > 0
            ? cause.message
            : "Failed to load earlier transcript entries.",
        );
      } finally {
        setLoadingEarlierAgentId(null);
      }
    },
    [loadingEarlierAgentId, readTranscriptPage],
  );

  const timestampFormat = useSettings().timestampFormat;

  // Every entry is a row on the agent's thread: a 2px line down the gutter
  // with a node where the entry is a step (the prompt, a tool run, the live
  // step, the ending). Prose sits on the line without a node of its own.
  const rows: ThreadRowSpec[] = [];
  if (state.status === "loading") {
    rows.push({
      key: "loading",
      content: (
        // A flat line at panel text size. A framed or centred loader would put
        // more on screen while waiting than the transcript does once it lands.
        <p
          className="text-[12px] leading-5 text-muted-foreground"
          role="status"
          aria-live="polite"
          data-subagent-transcript-loading="true"
        >
          Loading transcript…
        </p>
      ),
    });
  } else if (state.status === "error") {
    rows.push({
      key: "error",
      content: (
        <TranscriptUnavailable
          message={state.message}
          fallbackBody={fallbackBody}
          follow={follow}
        />
      ),
    });
  } else {
    sectionViews.forEach((section, sectionIndex) => {
      const { activityRun, instruction, items, groupedSteps, foldedRuns } = section;
      const lastSection = sectionIndex === sectionViews.length - 1;
      const showLiveTail = follow && lastSection && shouldShowSubagentLiveTail(items, fallbackBody);
      const showTerminalNotice = !follow && lastSection && terminalNotice !== null;
      const key = (part: string) => `${section.agentId}:${part}`;
      if (sectionViews.length > 1) {
        rows.push({
          key: key("agent"),
          content: (
            <p className="font-mono text-[10.5px] leading-4 text-muted-foreground">
              Agent {section.agentId}
            </p>
          ),
        });
      }
      // The instruction is the setup for whatever page is showing, so it stays
      // above the paging control: "Load earlier" then reads as earlier steps,
      // not as something before the prompt.
      if (instruction) {
        rows.push({
          key: key("instruction"),
          node: { state: "completed", y: INSTRUCTION_NODE_Y },
          className: "pt-1.5 pb-2",
          content: (
            <TranscriptInstruction
              instruction={instruction}
              environmentId={environmentId}
              threadId={threadId}
              cwd={cwd}
              timestampFormat={timestampFormat}
            />
          ),
        });
      }
      if (section.result.nextCursor !== undefined || (section.result.offset ?? 0) > 0) {
        rows.push({
          key: key("earlier"),
          className: "py-0.5",
          content: (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="-ml-2 text-[12px] text-muted-foreground hover:text-foreground"
              disabled={loadingEarlierAgentId !== null}
              onClick={() => void loadEarlier(section.agentId, section.result)}
            >
              {loadingEarlierAgentId === section.agentId ? "Loading earlier…" : "Load earlier"}
            </Button>
          ),
        });
      }
      if (earlierLoadError && sectionIndex === 0) {
        rows.push({
          key: key("earlier-error"),
          content: (
            <p className="text-[12px] leading-4 text-destructive-foreground">{earlierLoadError}</p>
          ),
        });
      }
      for (const step of groupedSteps) {
        if (step.kind === "tool-run") {
          rows.push({
            key: key(step.id),
            node: { state: "dot", y: ACTIVITY_NODE_Y },
            content: <ActivityGroup steps={step.steps} folded={foldedRuns.has(step.id)} />,
          });
        } else {
          rows.push({
            key: key(step.id),
            className: "py-1.5",
            content: (
              <TranscriptItem
                item={step.item}
                environmentId={environmentId}
                threadId={threadId}
                cwd={cwd}
                timestampFormat={timestampFormat}
              />
            ),
          });
        }
      }
      if (activityRun) {
        rows.push({
          key: key("activity"),
          node: { state: "dot", y: ACTIVITY_NODE_Y },
          attributes: { "data-subagent-transcript-activity": "true" },
          content: <ActivityGroup steps={activityRun.steps} />,
        });
      }
      if (showLiveTail && fallbackBody) {
        rows.push({ key: key("live-tail"), content: <LiveTail body={fallbackBody} /> });
      }
      if (showTerminalNotice && terminalNotice) {
        const tone = terminalNotice.tone ?? "stopped";
        rows.push({
          key: key("terminal"),
          node: { state: tone, y: LINE_NODE_Y },
          attributes: {
            "data-subagent-transcript-terminal": "true",
            "data-subagent-transcript-terminal-tone": tone,
          },
          content: (
            <p
              className={cn(
                "text-[12.5px] leading-4",
                tone === "failed" ? "text-destructive-foreground" : "text-muted-foreground",
              )}
            >
              <TranscriptTimestamp
                at={terminalNotice.createdAt}
                timestampFormat={timestampFormat}
                float
              />
              {terminalNotice.label}
            </p>
          ),
        });
      }
      if (follow && lastSection) {
        rows.push({
          key: key("live-step"),
          node: { state: liveState, y: LINE_NODE_Y },
          content: <TranscriptLiveLine label={liveStep?.trim() || "Working"} state={liveState} />,
        });
      }
      if (
        section.result.truncated &&
        section.result.offset === undefined &&
        section.result.nextCursor === undefined
      ) {
        rows.push({
          key: key("truncated"),
          content: (
            <p className="text-[12px] leading-4 text-muted-foreground">
              Transcript truncated to {section.result.entries.length} entries.
            </p>
          ),
        });
      }
      if (section.result.entries.length === 0 && !showLiveTail) {
        rows.push({
          key: key("empty"),
          content: (
            <TranscriptUnavailable message={null} fallbackBody={fallbackBody} follow={follow} />
          ),
        });
      }
    });
  }
  const threadRows = layoutThreadRows(rows, {
    fromAbove: threadFromAbove,
    continuesBelow: threadContinuesBelow,
  });

  return (
    <div className={cn("relative", scrollable && "flex min-h-0 flex-1 flex-col", className)}>
      <div
        ref={scrollElementRef}
        className={cn(scrollable && "min-h-0 flex-1 overflow-y-auto overscroll-contain")}
        data-subagent-transcript="true"
        onScroll={scrollable ? handleTranscriptScroll : undefined}
      >
        <div
          ref={contentElementRef}
          className={cn("flex flex-col", scrollable && "min-h-full")}
          data-subagent-transcript-steps="true"
        >
          {threadRows.map(({ spec, line }) => (
            <ThreadRow
              key={spec.key}
              node={spec.node}
              line={line}
              className={spec.className}
              attributes={spec.attributes}
            >
              {spec.content}
            </ThreadRow>
          ))}
          {/* Into the control below: the line runs on to the panel's foot. */}
          {threadContinuesBelow ? (
            <ThreadRow line={{ top: "edge", bottom: "edge" }} className="min-h-1.5 flex-1 py-0">
              {null}
            </ThreadRow>
          ) : null}
        </div>
      </div>
      {hasUnseenUpdates ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center">
          <Button
            type="button"
            variant="outline"
            size="xs"
            className="pointer-events-auto text-[12px]"
            onClick={jumpToLatest}
          >
            Jump to latest
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/** Where a row's node sits below its top, per kind of row: an activity line
 *  is 20px tall after 5px of padding, a one-line label 16px. */
const ACTIVITY_NODE_Y = 15;
const LINE_NODE_Y = 13;
/** The "Asked to" label line inside its group: 6px of row padding, 8px of
 *  group padding, then half the 16px label line. */
const INSTRUCTION_NODE_Y = 22;

/** The x the thread runs down, shared by every drawing in the agent view. */
const THREAD_LINE_CLASS = "absolute left-[13px] w-[2px] rounded-[1px] bg-muted-foreground";

interface ThreadRowSpec {
  readonly key: string;
  readonly node?: { readonly state: StrandNodeState; readonly y: number } | undefined;
  /** Replaces the row's default vertical padding. */
  readonly className?: string | undefined;
  readonly attributes?: Readonly<Record<string, string>> | undefined;
  readonly content: ReactNode;
}

/** Which part of a row the line covers: from its top edge or its node, down to
 *  its bottom edge or its node. Null ends: the row carries no line. */
export interface ThreadRowLine {
  readonly top: "edge" | "node" | null;
  readonly bottom: "edge" | "node" | null;
}

/**
 * Decides each row's share of the line. The thread starts at the first node
 * unless it comes in from above (the agent's identity block), and ends at the
 * last node unless it runs on into a control below.
 */
function layoutThreadRows(
  rows: ReadonlyArray<ThreadRowSpec>,
  options: { readonly fromAbove: boolean; readonly continuesBelow: boolean },
): ReadonlyArray<{ readonly spec: ThreadRowSpec; readonly line: ThreadRowLine }> {
  const first = options.fromAbove ? -1 : rows.findIndex((row) => row.node !== undefined);
  const last = options.continuesBelow
    ? rows.length
    : rows.findLastIndex((row) => row.node !== undefined);
  return rows.map((spec, index) => {
    const startsHere = !options.fromAbove && index === first;
    const endsHere = !options.continuesBelow && index === last;
    const covered = (options.fromAbove || (first !== -1 && index >= first)) && index <= last;
    return {
      spec,
      line: covered
        ? { top: startsHere ? "node" : "edge", bottom: endsHere ? "node" : "edge" }
        : { top: null, bottom: null },
    };
  });
}

/** One node on the thread, drawn by the same rules as every strand drawing. */
export function ThreadNode({
  state,
  y,
  x = 14,
}: {
  state: StrandNodeState;
  y: number;
  x?: number;
}) {
  return (
    <svg
      aria-hidden="true"
      width={20}
      height={20}
      viewBox="-10 -10 20 20"
      className="pointer-events-none absolute -translate-x-1/2 -translate-y-1/2 overflow-visible"
      style={{ left: x, top: y }}
      data-thread-node={state}
    >
      <StrandNodeShape node={{ key: "node", x: 0, y: 0, state, shape: "round", size: "row" }} />
    </svg>
  );
}

/** Rings and the attention ring keep the line out of their middles. */
function lineGapRadius(state: StrandNodeState): number {
  return isHollowNode(state) || state === "waiting"
    ? strandNodeRadius({ state, size: "row" }) + 1
    : 0;
}

/** A row on the thread: content on the 32px gutter, the line at 13px. */
export function ThreadRow({
  node,
  line,
  className,
  attributes,
  children,
}: {
  node?: { readonly state: StrandNodeState; readonly y: number } | undefined;
  line: ThreadRowLine;
  className?: string | undefined;
  attributes?: Readonly<Record<string, string>> | undefined;
  children: ReactNode;
}) {
  const gap = node ? lineGapRadius(node.state) : 0;
  const segments: Array<{ top: number; bottom: number | null }> = [];
  if (!node) {
    if (line.top !== null) {
      segments.push({ top: 0, bottom: null });
    }
  } else if (line.top === "edge" && line.bottom === "edge") {
    if (gap > 0) {
      segments.push({ top: 0, bottom: node.y - gap }, { top: node.y + gap, bottom: null });
    } else {
      segments.push({ top: 0, bottom: null });
    }
  } else if (line.top === "edge" && line.bottom === "node") {
    segments.push({ top: 0, bottom: node.y - gap });
  } else if (line.top === "node" && line.bottom === "edge") {
    segments.push({ top: node.y + gap, bottom: null });
  }
  return (
    <div
      className={cn("relative min-w-0 shrink-0 py-[5px] pr-3 pl-8", className)}
      data-thread-row="true"
      {...attributes}
    >
      {segments.map((segment) => (
        <span
          key={segment.top}
          aria-hidden="true"
          className={THREAD_LINE_CLASS}
          style={
            segment.bottom === null
              ? { top: segment.top, bottom: 0 }
              : { top: segment.top, height: Math.max(0, segment.bottom - segment.top) }
          }
        />
      ))}
      {node ? <ThreadNode state={node.state} y={node.y} /> : null}
      {children}
    </div>
  );
}

/**
 * The thread's ending: the line comes down the gutter and curves into the one
 * control at the panel's foot. Wrap the control; the parent clips the line
 * where the transcript above takes over.
 */
export function ThreadEnd({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <div className={cn("relative", className)} data-thread-end="true">
      <span
        aria-hidden="true"
        className={cn(THREAD_LINE_CLASS, "-left-[19px] h-[2000px]")}
        style={{ bottom: "calc(50% + 13px)" }}
      />
      <svg
        aria-hidden="true"
        viewBox="0 0 19 14"
        className="absolute top-[calc(50%-13px)] -left-[19px] h-[14px] w-[19px] overflow-visible"
      >
        <path
          d="M1 0C1 7.2 6.8 13 14 13H19"
          className="fill-none stroke-muted-foreground [stroke-linecap:round] [stroke-width:2px]"
        />
      </svg>
      {children}
    </div>
  );
}

function TranscriptTimestamp({
  at,
  timestampFormat,
  float = false,
}: {
  at: string | null;
  timestampFormat: TimestampFormat;
  /** Rides the top-right of an entry's prose, on the prose's own first line,
   *  rather than sitting in a meta row of its own. Floated rather than absolute
   *  so a long first line wraps around it instead of running under it. */
  float?: boolean;
}) {
  if (!at) {
    return null;
  }
  return (
    <span
      className={cn(
        "font-mono text-[10.5px] text-muted-foreground tabular-nums",
        float ? "float-right ml-2 h-[18px] leading-[18px]" : "shrink-0 leading-4",
      )}
      data-subagent-transcript-time="true"
    >
      {formatShortTimestamp(at, timestampFormat)}
    </span>
  );
}

function DisclosureButton({
  expanded,
  label,
  onToggle,
}: {
  expanded: boolean;
  label: string;
  onToggle: () => void;
}) {
  return (
    <button
      type="button"
      className="shrink-0 rounded-sm text-[12px] leading-4 text-muted-foreground transition-colors duration-150 outline-none select-none hover:text-foreground focus-ring"
      aria-expanded={expanded}
      onClick={onToggle}
    >
      {expanded ? "Hide" : label}
    </button>
  );
}

/** Indented body under a row, matching the timeline's detail rail. */
function DetailRail({ children }: { children: ReactNode }) {
  return <div className="mt-1 ml-1 border-l border-border pl-3">{children}</div>;
}

const ThinkingBlock = memo(function ThinkingBlock({
  item,
  timestampFormat,
}: {
  item: Extract<SubagentTranscriptViewItem, { kind: "thinking" }>;
  timestampFormat: TimestampFormat;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="min-w-0" data-subagent-transcript-entry="thinking">
      <div className="flex min-w-0 items-center gap-2 leading-5">
        <span className="min-w-0 flex-1 truncate text-[12px] leading-5 text-muted-foreground italic">
          {item.text}
        </span>
        <TranscriptTimestamp at={item.at} timestampFormat={timestampFormat} />
        <DisclosureButton
          expanded={expanded}
          label="Reasoning"
          onToggle={() => setExpanded((value) => !value)}
        />
      </div>
      {expanded ? (
        <DetailRail>
          <p className="text-[12px] leading-[18px] whitespace-pre-wrap wrap-break-word text-muted-foreground italic">
            {item.text}
          </p>
        </DetailRail>
      ) : null}
    </div>
  );
});

/** Agent prose is authored for a chat column. `chat-markdown-dense` (index.css)
 *  brings the whole block -- body, headings, lists, inline code -- down to
 *  12px/18px, so the drill-in reads at the size of the rows around it. */
const TRANSCRIPT_MARKDOWN_CLASS = "chat-markdown-dense text-[12px] leading-[18px]";

const TranscriptMessage = memo(function TranscriptMessage({
  item,
  environmentId,
  threadId,
  cwd,
  timestampFormat,
}: {
  item: Extract<SubagentTranscriptViewItem, { kind: "message" }>;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  cwd: string | undefined;
  timestampFormat: TimestampFormat;
}) {
  // The agent is the default voice here, so only the other roles are labelled.
  const label = item.role === "user" ? "Instruction" : item.role === "system" ? "System" : null;
  // A mid-run message to the agent can run to dozens of lines and is rarely
  // the interesting part of a transcript, so it opens folded to its first line.
  const foldable = item.role !== "assistant";
  const [expanded, setExpanded] = useState(false);
  const folded = foldable && !expanded;

  return (
    <div className="min-w-0" data-subagent-transcript-entry={item.role}>
      {/* A labelled role keeps its meta row: the label is the row's first line,
          and the time sits at the end of it. The agent's own prose has no label,
          so the time rides the first line of the prose instead. */}
      {label ? (
        <div className="flex min-w-0 items-baseline gap-2">
          <button
            type="button"
            className="shrink-0 rounded-sm text-[12px] leading-5 font-medium text-muted-foreground transition-colors duration-150 outline-none select-none hover:text-foreground focus-ring"
            aria-expanded={expanded}
            onClick={() => setExpanded((value) => !value)}
          >
            {label}
          </button>
          {folded ? (
            <button
              type="button"
              className="min-w-0 flex-1 truncate rounded-sm text-left text-[12px] leading-5 text-muted-foreground transition-colors duration-150 outline-none hover:text-foreground focus-ring"
              aria-expanded={expanded}
              onClick={() => setExpanded(true)}
            >
              {firstLine(item.text)}
            </button>
          ) : (
            <span className="flex-1" />
          )}
          <TranscriptTimestamp at={item.at} timestampFormat={timestampFormat} />
        </div>
      ) : null}
      {folded ? null : (
        <div
          className={cn(TRANSCRIPT_MARKDOWN_CLASS, "subagent-transcript-prose text-foreground")}
          data-subagent-transcript-message="true"
        >
          {label ? null : (
            <TranscriptTimestamp at={item.at} timestampFormat={timestampFormat} float />
          )}
          <ChatMarkdown
            text={item.text}
            cwd={cwd}
            environmentId={environmentId}
            threadId={threadId}
          />
        </div>
      )}
    </div>
  );
});

function firstLine(text: string): string {
  const line = text
    .split("\n")
    .map((value) => value.trim())
    .find((value) => value.length > 0);
  return line ?? text.trim();
}

const TranscriptItem = memo(
  function TranscriptItem({
    item,
    environmentId,
    threadId,
    cwd,
    timestampFormat,
  }: {
    item: SubagentTranscriptProseItem;
    environmentId: EnvironmentId;
    threadId: ThreadId;
    cwd: string | undefined;
    timestampFormat: TimestampFormat;
  }) {
    if (item.kind === "thinking") {
      return <ThinkingBlock item={item} timestampFormat={timestampFormat} />;
    }
    return (
      <TranscriptMessage
        item={item}
        environmentId={environmentId}
        threadId={threadId}
        cwd={cwd}
        timestampFormat={timestampFormat}
      />
    );
  },
  (previous, next) =>
    previous.environmentId === next.environmentId &&
    previous.threadId === next.threadId &&
    previous.cwd === next.cwd &&
    previous.timestampFormat === next.timestampFormat &&
    isSameSubagentTranscriptItem(previous.item, next.item),
);

/** Past this, an instruction is long enough to be worth folding. */
const INSTRUCTION_COLLAPSED_LINES = 4;
const INSTRUCTION_FOLD_CHARS = 220;

/** The prompt the agent was spawned with: the first stop on its thread, set in
 *  a quiet group since it is the setup for every step below it. */
const TranscriptInstruction = memo(function TranscriptInstruction({
  instruction,
  environmentId,
  threadId,
  cwd,
  timestampFormat,
}: {
  instruction: SubagentTranscriptInstruction;
  environmentId: EnvironmentId;
  threadId: ThreadId;
  cwd: string | undefined;
  timestampFormat: TimestampFormat;
}) {
  const [expanded, setExpanded] = useState(false);
  const foldable =
    instruction.text.length > INSTRUCTION_FOLD_CHARS ||
    instruction.text.split("\n").length > INSTRUCTION_COLLAPSED_LINES;
  const folded = foldable && !expanded;

  return (
    <div
      className="min-w-0 surface-group px-2.5 py-2"
      data-subagent-transcript-instruction="true"
      data-subagent-transcript-entry={instruction.label === "System" ? "system" : "user"}
    >
      <div className="flex min-w-0 items-baseline gap-2">
        <span className="shrink-0 text-[12px] leading-4 text-muted-foreground select-none">
          {instruction.label === "System" ? "System" : "Asked to"}
        </span>
        <span className="flex-1" />
        <TranscriptTimestamp at={instruction.at} timestampFormat={timestampFormat} />
        {foldable ? (
          <DisclosureButton
            expanded={expanded}
            label="Show all"
            onToggle={() => setExpanded((value) => !value)}
          />
        ) : null}
      </div>
      {folded ? (
        <p className="mt-0.5 line-clamp-4 text-[12.5px] leading-[18px] whitespace-pre-wrap wrap-break-word text-foreground">
          {instruction.text}
        </p>
      ) : (
        <div
          className={cn(TRANSCRIPT_MARKDOWN_CLASS, "mt-0.5 text-[12.5px] text-foreground")}
          data-subagent-transcript-message="true"
        >
          <ChatMarkdown
            text={instruction.text}
            cwd={cwd}
            environmentId={environmentId}
            threadId={threadId}
          />
        </div>
      )}
    </div>
  );
});

/** What a live agent is doing right now, on the thread's live node. */
function TranscriptLiveLine({ label, state }: { label: string; state: "running" | "waiting" }) {
  return (
    <p
      className={cn(
        "line-clamp-2 min-w-0 text-[12.5px] leading-4 font-medium wrap-break-word",
        state === "waiting" ? "text-warning-foreground" : "text-foreground",
      )}
      data-subagent-transcript-live-step="true"
    >
      {label}
    </p>
  );
}

/** The agent's newest words, streamed ahead of the written transcript. */
const LiveTail = memo(function LiveTail({ body }: { body: string }) {
  return (
    <div className="min-w-0" data-subagent-transcript-live="true">
      <span className="text-[12px] leading-4 text-muted-foreground select-none">Writing</span>
      <p className="mt-0.5 text-[12px] leading-[18px] whitespace-pre-wrap wrap-break-word text-foreground">
        {body}
      </p>
    </div>
  );
});

/** A transcript can be legitimately absent: the provider may not have flushed
 *  the agent's first message yet. Lead with what the agent is doing and keep
 *  the provider's own wording available rather than in the reader's face. */
function TranscriptUnavailable({
  message,
  fallbackBody,
  follow,
}: {
  message: string | null;
  fallbackBody: string | null;
  follow: boolean;
}) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="space-y-1.5" data-subagent-transcript-error="true">
      <p className="text-[12px] leading-4 text-muted-foreground">
        {follow
          ? "Waiting for the agent's first transcript entry."
          : "No transcript is available for this agent."}
      </p>
      {fallbackBody ? (
        <p className="text-[12px] leading-[18px] whitespace-pre-wrap wrap-break-word text-foreground">
          {fallbackBody}
        </p>
      ) : null}
      {message ? (
        <div>
          <DisclosureButton
            expanded={expanded}
            label="Details"
            onToggle={() => setExpanded((value) => !value)}
          />
          {expanded ? (
            <p className="mt-1 text-[12px] leading-4 text-muted-foreground">{message}</p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
