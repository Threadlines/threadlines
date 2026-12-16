/**
 * A turn that set agents going, for the agent lines' browser tests: two
 * threads it started and up to seven subagents, in the states the lines
 * draw (working, one needs the user, seven at once, one done, turn done).
 */
import {
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { createRef } from "react";
import type { LegendListRef } from "@legendapp/list/react";

import type { SubagentProgressItem } from "../../session-logic";
import { useStore } from "../../store";
import type { SidebarThreadSummary } from "../../types";

export const SCENE_ENVIRONMENT_ID = EnvironmentId.make("environment-local");
/** The linked computer the second started thread runs on. */
const STUDIO_ENVIRONMENT_ID = EnvironmentId.make("environment-studio");
export const SCENE_THREAD_ID = ThreadId.make("thread-parent");
export const SCENE_TURN_ID = TurnId.make("turn-split");
const PROJECT_ID = ProjectId.make("project-1");
const TURN_STARTED_AT = "2026-04-13T12:00:00.000Z";

export type AgentLinesSceneState = "working" | "needs" | "many" | "done1" | "turn";

/** The list renders every row in order; nothing here is about scrolling. */
export async function legendListMock() {
  const React = await import("react");
  function LegendList(props: {
    data: Array<{ id: string }>;
    keyExtractor: (item: { id: string }) => string;
    renderItem: (args: { item: { id: string } }) => React.ReactNode;
    ListHeaderComponent?: React.ReactNode;
    ListFooterComponent?: React.ReactNode;
    ref?: React.Ref<LegendListRef>;
  }) {
    React.useImperativeHandle(
      props.ref,
      () =>
        ({
          scrollToEnd: () => undefined,
          scrollToIndex: async () => undefined,
          getState: () => ({ isAtEnd: true }),
        }) as unknown as LegendListRef,
    );
    return (
      <div data-testid="legend-list">
        {props.ListHeaderComponent}
        {props.data.map((item) => (
          <div key={props.keyExtractor(item)}>{props.renderItem({ item })}</div>
        ))}
        {props.ListFooterComponent}
      </div>
    );
  }
  return { LegendList };
}

const SUBAGENT_NAMES = [
  ["Find unused settings keys", 'Grep "legacyProxy" in apps/web'],
  ["Check provider settings copy", "Read settings/providers.tsx"],
  ["Trace theme option reads", "Read theme/tokens.ts"],
  ["Audit keyboard shortcut list", "Read keybindings.ts"],
  ["Scan onboarding toggles", "Read onboarding/steps.tsx"],
  ["Check mobile settings layout", "Read SettingsSheet.tsx"],
  ["Compare defaults with docs", "Read defaults.ts"],
] as const;

export function sceneSubagent(
  index: number,
  status: SubagentProgressItem["status"],
  step?: string,
): SubagentProgressItem {
  const [name, defaultStep] = SUBAGENT_NAMES[index]!;
  return {
    id: `agent-${index + 1}`,
    agentThreadId: `agent-${index + 1}`,
    transcriptAgentId: `agent-${index + 1}`,
    sessionProvider: ProviderDriverKind.make("claudeAgent"),
    turnId: SCENE_TURN_ID,
    label: "Subagent",
    nickname: name,
    role: null,
    objective: name,
    status,
    statusLabel:
      status === "waiting" ? "Needs approval" : status === "completed" ? "Done" : "Running",
    model: "claude-haiku-5-5",
    reasoningEffort: null,
    liveBody: null,
    telemetry: {
      step: status === "waiting" ? "wants to edit providers.tsx" : (step ?? defaultStep),
      totalTokens: null,
      toolUses: null,
      durationMs: null,
      additions: null,
      deletions: null,
    },
    createdAt: new Date(Date.now() - (90 - index * 12) * 1_000).toISOString(),
    updatedAt: TURN_STARTED_AT,
  };
}

export function sceneSubagents(state: AgentLinesSceneState): SubagentProgressItem[] {
  switch (state) {
    case "working":
      return [0, 1, 2].map((index) => sceneSubagent(index, "running"));
    case "needs":
      return [
        sceneSubagent(0, "running"),
        sceneSubagent(1, "waiting"),
        sceneSubagent(2, "running"),
      ];
    case "many":
      return [0, 1, 2, 3, 4, 5, 6].map((index) => sceneSubagent(index, "running"));
    case "done1":
      return [
        sceneSubagent(0, "completed"),
        sceneSubagent(1, "running"),
        sceneSubagent(2, "running"),
      ];
    case "turn":
      return [0, 1, 2].map((index) => sceneSubagent(index, "completed"));
  }
}

function childThread(
  id: string,
  title: string,
  driver: "codex" | "claudeAgent",
  running: boolean,
  startedSecondsAgo: number,
  environmentId: EnvironmentId = SCENE_ENVIRONMENT_ID,
): SidebarThreadSummary {
  const startedAt = new Date(Date.now() - startedSecondsAgo * 1_000).toISOString();
  return {
    id: ThreadId.make(id),
    environmentId,
    projectId: PROJECT_ID,
    title,
    interactionMode: "default",
    session: {
      provider: ProviderDriverKind.make(driver),
      providerInstanceId: ProviderInstanceId.make(driver),
      status: running ? "running" : "ready",
    },
    createdAt: startedAt,
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    updatedAt: startedAt,
    latestTurn: {
      turnId: TurnId.make(`${id}-turn`),
      state: running ? "running" : "completed",
      requestedAt: startedAt,
      startedAt,
      completedAt: running ? null : new Date().toISOString(),
      assistantMessageId: null,
    },
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    latestUserMessageAt: startedAt,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    parentThreadId: SCENE_THREAD_ID,
    parentTurnId: SCENE_TURN_ID,
  } as SidebarThreadSummary;
}

/** Puts the turn's two started threads in the store, running or finished:
 *  one here, one on a linked computer ("Studio PC"). */
export function seedStartedThreads(
  state: AgentLinesSceneState,
  {
    withRemote = true,
    // false: the linked computer's threads aren't loaded, so the line falls
    // back to the parent's record of the child.
    remoteSummary = true,
    // The local thread settled with a plan for the user to review.
    planReady = false,
  } = {},
) {
  const localThread = childThread(
    "thread-proxy",
    "Remove the legacy proxy setting",
    "codex",
    state !== "done1" && state !== "turn",
    252,
  );
  const local = planReady
    ? { ...localThread, interactionMode: "plan" as const, hasActionableProposedPlan: true }
    : localThread;
  const remote = childThread(
    "thread-prefs",
    "Move notification prefs to the new store",
    "claudeAgent",
    state !== "turn",
    167,
    STUDIO_ENVIRONMENT_ID,
  );
  const environment = (
    threads: SidebarThreadSummary[],
    threadShellById: Record<string, unknown> = {},
  ) => ({
    ...emptyEnvironmentState(),
    threadIds: threads.map((thread) => thread.id),
    sidebarThreadSummaryById: Object.fromEntries(threads.map((thread) => [thread.id, thread])),
    threadShellById,
  });
  useStore.setState((current) => ({
    // A test store: the parent's shell carries only what the lines read.
    environmentStateById: {
      ...current.environmentStateById,
      [SCENE_ENVIRONMENT_ID]: environment([local], {
        [SCENE_THREAD_ID]: {
          remoteChildren: withRemote
            ? [
                {
                  environmentId: STUDIO_ENVIRONMENT_ID,
                  label: "Studio PC",
                  threadId: remote.id,
                  handle: "Opus 5.5",
                  title: remote.title,
                  attachmentEpoch: 0,
                  cachedStatus: state === "turn" ? "idle" : "working",
                  updatedAt: remote.updatedAt,
                },
              ]
            : [],
        },
      }),
      [STUDIO_ENVIRONMENT_ID]: environment(withRemote && remoteSummary ? [remote] : []),
    } as never,
  }));
}

function emptyEnvironmentState() {
  return {
    projectIds: [],
    projectById: {},
    threadIds: [],
    threadIdsByProjectId: {},
    threadShellById: {},
    threadSessionById: {},
    threadTurnStateById: {},
    messagesByThreadId: {},
    activitiesByThreadId: {},
    proposedPlanIdsByThreadId: {},
    proposedPlanByThreadId: {},
    turnDiffIdsByThreadId: {},
    turnDiffSummaryByThreadId: {},
    agentRequestsByThreadId: {},
    childRequestsByThreadId: {},
    sidebarThreadSummaryById: {},
    bootstrapComplete: true,
  };
}

/** The turn's timeline: the ask, the split, the threads it started, and
 *  (once it is done) its answer. */
export function sceneTimelineEntries(state: AgentLinesSceneState) {
  const done = state === "turn";
  return [
    {
      id: "entry-ask",
      kind: "message" as const,
      createdAt: TURN_STARTED_AT,
      message: {
        id: "ask" as never,
        role: "user" as const,
        text: "Audit the settings pages for dead options and fix what you find.",
        createdAt: TURN_STARTED_AT,
        streaming: false,
      },
    },
    {
      id: "entry-split",
      kind: "message" as const,
      createdAt: "2026-04-13T12:00:05.000Z",
      message: {
        id: "split" as never,
        role: "assistant" as const,
        text: "I'll split this by area. Two bigger pieces go to their own threads, and three subagents sweep the rest.",
        turnId: SCENE_TURN_ID,
        createdAt: "2026-04-13T12:00:05.000Z",
        completedAt: "2026-04-13T12:00:06.000Z",
        streaming: false,
      },
    },
    {
      id: "entry-thread-start",
      kind: "work" as const,
      createdAt: "2026-04-13T12:00:10.000Z",
      entry: {
        id: "work-thread-start",
        createdAt: "2026-04-13T12:00:10.000Z",
        completedAt: "2026-04-13T12:00:11.000Z",
        turnId: SCENE_TURN_ID,
        label: "MCP tool call",
        detail: "threadlines_room.thread_start",
        tone: "tool" as const,
        itemType: "mcp_tool_call" as const,
        mcpCall: { server: "threadlines_room", tool: "thread_start" },
        executionState: "completed" as const,
        toolResult: JSON.stringify({
          outcome: "started",
          threads: [
            { threadId: "thread-proxy", title: "Remove the legacy proxy setting" },
            {
              threadId: "thread-prefs",
              title: "Move notification prefs to the new store",
              workspace: "remote",
            },
          ],
        }),
      },
    },
    {
      id: "entry-meanwhile",
      kind: "message" as const,
      createdAt: "2026-04-13T12:00:20.000Z",
      message: {
        id: done ? ("answer" as never) : ("meanwhile" as never),
        role: "assistant" as const,
        text: done
          ? "All five pieces are in. Eleven unused keys are gone and three labels are fixed."
          : "While those run, I am checking the remaining pages here.",
        turnId: SCENE_TURN_ID,
        createdAt: "2026-04-13T12:00:20.000Z",
        completedAt: done ? "2026-04-13T12:06:12.000Z" : "2026-04-13T12:00:21.000Z",
        streaming: false,
      },
    },
  ];
}

const noop = () => undefined;

export function sceneProps(state: AgentLinesSceneState) {
  const working = state !== "turn";
  return {
    isWorking: working,
    activeTurnInProgress: working,
    activeTurnId: working ? SCENE_TURN_ID : null,
    activeTurnStartedAt: working ? new Date(Date.now() - 92_000).toISOString() : null,
    listRef: createRef<LegendListRef | null>(),
    turnDiffSummaryByAssistantMessageId: new Map(),
    routeThreadKey: `${SCENE_ENVIRONMENT_ID}:${SCENE_THREAD_ID}`,
    onOpenTurnDiff: noop,
    revertTurnCountByUserMessageId: new Map(),
    onRevertUserMessage: noop,
    isRevertingCheckpoint: false,
    onImageExpand: noop,
    onPreviewFile: noop,
    activeThreadEnvironmentId: SCENE_ENVIRONMENT_ID,
    activeThreadId: SCENE_THREAD_ID,
    markdownCwd: undefined,
    resolvedTheme: "dark" as const,
    timestampFormat: "24-hour" as const,
    workspaceRoot: undefined,
    onIsAtEndChange: noop,
    onOpenAgentsPanel: noop,
    onOpenThread: noop,
    timelineEntries: sceneTimelineEntries(state),
    turnAgents: { subagents: sceneSubagents(state) },
  };
}
