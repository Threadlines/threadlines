import { scopeThreadRef } from "@threadlines/client-runtime";
import {
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { THREAD_ACTION_REQUESTED } from "@threadlines/shared/threadActionRequest";
import { describe, expect, it } from "vite-plus/test";

import { useStore } from "../../store";
import type { SidebarThreadSummary, Thread } from "../../types";
import {
  closingThreadsForAction,
  threadActionReviewMode,
  type ThreadActionReviewProps,
} from "./ThreadActionRequestCard";

const ENV = EnvironmentId.make("local");
const PROJECT_ID = ProjectId.make("proj-1");
const SOURCE_ID = ThreadId.make("thread-source");
const OTHER_ID = ThreadId.make("thread-other");
const CHILD_ID = ThreadId.make("thread-child");
const ARCHIVED_CHILD_ID = ThreadId.make("thread-child-archived");
const TURN_ID = TurnId.make("turn-1");
const ACTIVITY_ID = EventId.make("act-1");
const NOW = "2026-10-01T00:00:00.000Z";
const DRIVER = ProviderDriverKind.make("codex");
const MODEL = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" };

function makeRequest(
  overrides: Partial<ThreadActionReviewProps["request"]> = {},
): ThreadActionReviewProps["request"] {
  return {
    activityId: ACTIVITY_ID,
    action: "delete",
    targetThreadId: OTHER_ID,
    targetTitle: "Target thread",
    projectTitle: "Project",
    children: [{ threadId: CHILD_ID, title: "Child thread" }],
    guard: "guard-1",
    ...overrides,
  };
}

function makeSummary(
  id: ThreadId,
  overrides: Partial<SidebarThreadSummary> = {},
): SidebarThreadSummary {
  return {
    id,
    environmentId: ENV,
    projectId: PROJECT_ID,
    title: id === SOURCE_ID ? "Source" : id === OTHER_ID ? "Target thread" : "Child thread",
    interactionMode: "default",
    session: {
      provider: DRIVER,
      status: "ready",
      createdAt: NOW,
      updatedAt: NOW,
      orchestrationStatus: "ready",
    },
    createdAt: NOW,
    archivedAt: null,
    pinnedAt: null,
    doneOverride: null,
    lastSeenAt: null,
    latestTurn: {
      turnId: TURN_ID,
      state: "completed",
      requestedAt: NOW,
      startedAt: NOW,
      completedAt: NOW,
      assistantMessageId: MessageId.make("reply-1"),
    },
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    latestUserMessageAt: NOW,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    ...(id === CHILD_ID ? { parentThreadId: OTHER_ID, attachedToParent: true } : {}),
    ...overrides,
  };
}

function makeState(
  options: {
    request?: ThreadActionReviewProps["request"];
    projectName?: string;
    leadThreadId?: ThreadId | null;
    sourceThread?: Partial<Pick<Thread, "activities" | "latestTurn" | "voiceActive" | "goal">>;
    summaries?: Record<string, SidebarThreadSummary | undefined>;
  } = {},
) {
  const request = options.request ?? makeRequest();
  const base = useStore.getState();
  const envState =
    base.environmentStateById[ENV] ??
    (base.activeEnvironmentId ? base.environmentStateById[base.activeEnvironmentId] : undefined);
  const latestTurn =
    options.sourceThread?.latestTurn !== undefined
      ? options.sourceThread.latestTurn
      : {
          turnId: TURN_ID,
          state: "completed" as const,
          requestedAt: NOW,
          startedAt: NOW,
          completedAt: NOW,
          assistantMessageId: MessageId.make("reply-1"),
        };
  const activities = options.sourceThread?.activities ?? [
    {
      id: ACTIVITY_ID,
      kind: THREAD_ACTION_REQUESTED,
      turnId: TURN_ID,
      createdAt: NOW,
      tone: "info" as const,
      summary: "Requested deletion",
      payload: request,
    },
  ];
  const summaries: Record<string, SidebarThreadSummary> = {};
  const defaults: Record<string, SidebarThreadSummary | undefined> = {
    [SOURCE_ID]: makeSummary(SOURCE_ID),
    [OTHER_ID]: makeSummary(OTHER_ID),
    [CHILD_ID]: makeSummary(CHILD_ID),
    ...options.summaries,
  };
  for (const [id, value] of Object.entries(defaults)) {
    if (value) summaries[id] = value;
  }
  return {
    ...base,
    environmentStateById: {
      ...base.environmentStateById,
      [ENV]: {
        ...envState,
        projectIds: [PROJECT_ID],
        projectById: {
          [PROJECT_ID]: {
            id: PROJECT_ID,
            environmentId: ENV,
            kind: "workspace" as const,
            name: options.projectName ?? "Project",
            cwd: "/tmp/project",
            defaultModelSelection: MODEL,
            createdAt: NOW,
            updatedAt: NOW,
            scripts: [],
            leadThreadId: options.leadThreadId ?? null,
          },
        },
        threadIds: [SOURCE_ID],
        threadIdsByProjectId: { [PROJECT_ID]: [SOURCE_ID] },
        threadShellById: {
          [SOURCE_ID]: {
            id: SOURCE_ID,
            environmentId: ENV,
            codexThreadId: null,
            projectId: PROJECT_ID,
            title: "Source",
            modelSelection: MODEL,
            runtimeMode: "full-access" as const,
            interactionMode: "default" as const,
            error: null,
            createdAt: NOW,
            archivedAt: null,
            pinnedAt: null,
            doneOverride: null,
            lastSeenAt: null,
            updatedAt: NOW,
            branch: null,
            worktreePath: null,
            effectiveCwd: null,
            goal: options.sourceThread?.goal ?? null,
            voiceActive: options.sourceThread?.voiceActive ?? false,
            diffStatBaselineTurnCount: 0,
          },
        },
        threadSessionById: {
          [SOURCE_ID]: {
            provider: "codex",
            status: "ready",
            createdAt: NOW,
            updatedAt: NOW,
            orchestrationStatus: "ready",
          },
        },
        threadTurnStateById: {
          [SOURCE_ID]: { latestTurn },
        },
        messagesByThreadId: { [SOURCE_ID]: [] },
        activitiesByThreadId: { [SOURCE_ID]: activities },
        proposedPlanIdsByThreadId: { [SOURCE_ID]: [] },
        proposedPlanByThreadId: { [SOURCE_ID]: {} },
        turnDiffIdsByThreadId: { [SOURCE_ID]: [] },
        turnDiffSummaryByThreadId: { [SOURCE_ID]: {} },
        agentRequestsByThreadId: {},
        childRequestsByThreadId: {},
        sidebarThreadSummaryById: summaries,
      },
    },
  } as ReturnType<typeof useStore.getState>;
}

describe("ThreadActionRequestCard logic", () => {
  const source = scopeThreadRef(ENV, SOURCE_ID);

  it("scopes closing threads with titles and current-thread identity", () => {
    const children = [
      { threadId: CHILD_ID, title: "Active child" },
      { threadId: ARCHIVED_CHILD_ID, title: "Archived child", archived: true },
    ];
    expect(
      closingThreadsForAction(source, {
        action: "unarchive",
        targetThreadId: OTHER_ID,
        targetTitle: "Target thread",
        children,
      }),
    ).toEqual([]);
    expect(
      closingThreadsForAction(source, {
        action: "delete",
        targetThreadId: OTHER_ID,
        targetTitle: "Target thread",
        children,
      }),
    ).toEqual([{ ref: scopeThreadRef(ENV, OTHER_ID), title: "Target thread", isCurrent: false }]);
    expect(
      closingThreadsForAction(source, {
        action: "archive",
        targetThreadId: SOURCE_ID,
        targetTitle: "Source",
        children,
      }),
    ).toEqual([
      { ref: scopeThreadRef(ENV, SOURCE_ID), title: "Source", isCurrent: true },
      { ref: scopeThreadRef(ENV, CHILD_ID), title: "Active child", isCurrent: false },
    ]);
  });

  it.each(["interrupted", "error", null] as const)(
    "allows review when target and child last turns are settled (%s)",
    (state) => {
      const request = makeRequest();
      const storeState = makeState({
        request,
        summaries: {
          [OTHER_ID]: makeSummary(OTHER_ID, {
            latestTurn: state ? { ...makeSummary(OTHER_ID).latestTurn!, state } : null,
          }),
          [CHILD_ID]: makeSummary(CHILD_ID, {
            latestTurn: state ? { ...makeSummary(CHILD_ID).latestTurn!, state } : null,
          }),
        },
      });
      expect(threadActionReviewMode({ source, projectId: PROJECT_ID, request }, storeState)).toBe(
        "review",
      );
    },
  );

  it.each([
    "thread rename",
    "project rename",
    "pin",
    "project lead",
    "archived reappears",
  ] as const)("switches to dismiss-only when scope drifts (%s)", (drift) => {
    const request =
      drift === "archived reappears"
        ? makeRequest({ targetArchivedAt: NOW, children: [] })
        : makeRequest();
    const storeState = makeState({
      request,
      ...(drift === "project rename" ? { projectName: "Renamed" } : {}),
      ...(drift === "project lead" ? { leadThreadId: OTHER_ID } : {}),
      summaries: {
        [OTHER_ID]: makeSummary(OTHER_ID, {
          ...(drift === "thread rename" ? { title: "Renamed" } : {}),
          ...(drift === "pin" ? { pinnedAt: NOW } : {}),
        }),
      },
    });
    expect(threadActionReviewMode({ source, projectId: PROJECT_ID, request }, storeState)).toBe(
      "dismiss",
    );
  });

  it.each(["newer turn", "running", "answered", "target working"] as const)(
    "returns null when the request is ineligible (%s)",
    (reason) => {
      const request = makeRequest();
      const storeState = makeState({
        request,
        sourceThread: {
          latestTurn: {
            turnId: reason === "newer turn" ? TurnId.make("turn-2") : TURN_ID,
            state: reason === "running" ? "running" : "completed",
            requestedAt: NOW,
            startedAt: NOW,
            completedAt: reason === "running" ? null : NOW,
            assistantMessageId: reason === "running" ? null : MessageId.make("reply-1"),
          },
          ...(reason === "answered"
            ? {
                activities: [
                  {
                    id: ACTIVITY_ID,
                    kind: THREAD_ACTION_REQUESTED,
                    turnId: TURN_ID,
                    createdAt: NOW,
                    tone: "info",
                    summary: "Requested deletion",
                    payload: request,
                  },
                  {
                    id: EventId.make("ans-1"),
                    kind: "thread.action-answered",
                    turnId: TURN_ID,
                    createdAt: NOW,
                    tone: "info",
                    summary: "Declined request",
                    payload: { activityId: ACTIVITY_ID, action: "dismiss" },
                  },
                ],
              }
            : {}),
        },
        ...(reason === "target working"
          ? {
              summaries: {
                [OTHER_ID]: makeSummary(OTHER_ID, {
                  session: {
                    provider: DRIVER,
                    status: "running",
                    createdAt: NOW,
                    updatedAt: NOW,
                    orchestrationStatus: "running",
                  },
                }),
              },
            }
          : {}),
      });
      expect(
        threadActionReviewMode({ source, projectId: PROJECT_ID, request }, storeState),
      ).toBeNull();
    },
  );
});
