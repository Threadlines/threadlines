import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadMoveId,
  ThreadMoveRequestId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationSession,
  type OrchestrationThreadShell,
  type PullRequestActionInput,
  type PullRequestActivity,
  type PullRequestCheck,
  type PullRequestDetail,
  type PullRequestMergeMethod,
  PullRequestServiceError,
  type VcsStatusRemoteResult,
} from "@threadlines/contracts";
import { pastedTextsIn } from "@threadlines/shared/pastedText";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { GitManager, type GitManagerShape } from "../../git/GitManager.ts";
import { GitWorkflowService } from "../../git/GitWorkflowService.ts";
import type { GitWorktreeEntry } from "../../vcs/GitVcsDriver.ts";
import {
  PullRequestService,
  type PullRequestServiceShape,
} from "../../pullRequest/PullRequestService.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { PullRequestAutomationWatcher } from "../Services/PullRequestAutomationWatcher.ts";
import {
  makeThreadActionGate,
  ThreadActionGate,
  type ThreadActionGateShape,
} from "../../moves/ThreadActionGate.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { makePullRequestAutomationWatcherLive } from "./PullRequestAutomationWatcher.ts";

const NOW_ISO = "2026-05-04T10:00:00.000Z";
const PROJECT_ID = ProjectId.make("project-auto-fix");
const THREAD_ID = ThreadId.make("thread-auto-fix");
const REPOSITORY = "acme/widgets";
const PR_NUMBER = 42;

function project(overrides: Partial<OrchestrationProjectShell> = {}): OrchestrationProjectShell {
  return {
    id: PROJECT_ID,
    kind: "workspace",
    title: "Widgets",
    workspaceRoot: "/repos/widgets",
    repositoryIdentity: {
      canonicalKey: "github|acme/widgets",
      locator: {
        source: "git-remote",
        remoteName: "origin",
        remoteUrl: "https://github.com/acme/widgets.git",
      },
      displayName: REPOSITORY,
      provider: "github",
      owner: "acme",
      name: "widgets",
    },
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    ...overrides,
  };
}

function thread(overrides: Partial<OrchestrationThreadShell> = {}): OrchestrationThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Fix the widget",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5-codex" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "fix-the-widget",
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: true,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    session: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    handedBackAt: null,
    handedBackTurnId: null,
    awaitedChildThreadCount: 0,
    pendingChildApproval: false,
    pendingSettingsChange: false,
    pendingSecretRequest: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    cumulativeDiffStat: null,
    diffStatBaselineTurnCount: 0,
    ...overrides,
  };
}

const OPEN_PULL_REQUEST: VcsStatusRemoteResult = {
  hasUpstream: true,
  aheadCount: 0,
  behindCount: 0,
  pr: {
    number: PR_NUMBER,
    title: "Fix the widget",
    url: `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`,
    baseRef: "main",
    headRef: "fix-the-widget",
    state: "open",
  },
};

function detail(checks: readonly PullRequestCheck[]): PullRequestDetail {
  return {
    provider: "github",
    projectId: PROJECT_ID,
    projectTitle: "Widgets",
    workspaceRoot: "/repos/widgets",
    repository: REPOSITORY,
    number: PR_NUMBER,
    title: "Fix the widget",
    body: "",
    url: `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`,
    author: { login: "will", isBot: false, avatarUrl: null },
    state: "open",
    isDraft: false,
    mergeability: "mergeable",
    additions: 1,
    deletions: 0,
    changedFiles: 1,
    headBranch: "fix-the-widget",
    baseBranch: "main",
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
    mergedAt: null,
    closedAt: null,
    viewerIsAuthor: true,
    reviewers: [],
    labels: [],
    checks,
    checksState: checks.some((check) => check.status === "failure") ? "failure" : "success",
    viewer: { canWrite: true, canReview: false, canManage: true },
    mergeMethods: ["squash"],
    capabilities: {
      diff: true,
      comment: true,
      actions: [],
      mergeMethods: ["squash"],
      updateMethods: ["merge"],
      reactions: true,
      review: { inlineComment: true, reply: true, resolve: true, verdicts: ["comment"] },
      reviewers: { request: true, listCandidates: true },
      edit: { pullRequest: true, comment: true },
    },
    baseComparison: "up-to-date",
    behindBy: 0,
    autoMergeEnabled: false,
    isStacked: false,
    defaultBranch: "main",
  };
}

const PASSING_CHECK: PullRequestCheck = {
  name: "typecheck",
  status: "success",
  description: null,
  url: "https://github.com/acme/widgets/runs/1",
};
const FAILING_CHECK: PullRequestCheck = { ...PASSING_CHECK, status: "failure" };
const PENDING_CHECK: PullRequestCheck = { ...PASSING_CHECK, status: "pending" };

const RUNNING_TURN = {
  turnId: TurnId.make("turn-1"),
  state: "running",
  requestedAt: NOW_ISO,
  startedAt: NOW_ISO,
  completedAt: null,
  assistantMessageId: null,
} as const;

/** A pull request GitHub would merge right now, once its checks allow. */
function mergeable(checks: readonly PullRequestCheck[]): PullRequestDetail {
  const base = detail(checks);
  return {
    ...base,
    checksState: checks.some((check) => check.status === "pending")
      ? "pending"
      : checks.some((check) => check.status === "failure")
        ? "failure"
        : "success",
    mergeGate: "clear",
    capabilities: { ...base.capabilities, actions: ["merge"] },
  };
}

function activity(
  comments: PullRequestActivity["comments"] = [],
  reviewThreads: PullRequestActivity["reviewThreads"] = [],
): PullRequestActivity {
  return { comments, commits: [], reviewThreads, reactions: [] };
}

function reviewerComment(id: string, body: string): PullRequestActivity["comments"][number] {
  return {
    id,
    kind: "issue-comment",
    author: { login: "dana", isBot: false, avatarUrl: null },
    body,
    createdAt: NOW_ISO,
    url: null,
    reviewState: null,
    reactions: [],
    viewerIsAuthor: false,
  };
}

/** Every read the watcher makes, scripted per sweep so a test can change one. */
interface HostScript {
  /** The status of the thread's checkout, and of any other not in `remoteAt`. */
  readonly remote: VcsStatusRemoteResult | null;
  /** The status of other checkouts, by folder. */
  readonly remoteAt?: Readonly<Record<string, VcsStatusRemoteResult | null>>;
  /**
   * The repository's checkouts, as `git worktree list` gives them; by default
   * the main one, on the thread's branch. Null where the list fails.
   */
  readonly worktrees?: ReadonlyArray<GitWorktreeEntry> | null;
  readonly detail: PullRequestDetail;
  readonly activity: PullRequestActivity | "fail";
  /** What a merge, or arming one, does; an action the test did not expect fails it. */
  readonly merge?: () => Effect.Effect<{ state: "merged" | "open" }, PullRequestServiceError>;
  /** What the host reports once `merge` has run, where that differs from `detail`. */
  readonly detailAfterMerge?: PullRequestDetail | "fail";
  /** The repository the host answers from, where it has been renamed since. */
  readonly renamedTo?: string;
}

/** The engine's word that one of the thread's pull request switches came on. */
function switchedOn(
  change: ({ readonly autoFix: true } | { readonly autoMerge: PullRequestMergeMethod }) & {
    readonly pullRequestNumber?: number;
  },
  threadId = THREAD_ID,
): OrchestrationEvent {
  return {
    sequence: 1,
    eventId: EventId.make("event-switched-on"),
    aggregateKind: "thread",
    aggregateId: threadId,
    occurredAt: NOW_ISO,
    commandId: CommandId.make("command-switched-on"),
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.pull-request-automation-changed",
    payload: { threadId, ...change, updatedAt: NOW_ISO },
  };
}

/** A session whose agent ended its turn on a run in the background it will wake up for. */
const AWAITING_BACKGROUND: OrchestrationSession = {
  threadId: THREAD_ID,
  status: "ready",
  providerName: null,
  runtimeMode: "full-access",
  activeTurnId: null,
  lastError: null,
  updatedAt: NOW_ISO,
  pendingBackgroundTaskCount: 1,
  awaitedBackgroundTaskCount: 1,
};

/** The same session once that run is over. */
const BACKGROUND_DONE: OrchestrationSession = {
  ...AWAITING_BACKGROUND,
  pendingBackgroundTaskCount: 0,
  awaitedBackgroundTaskCount: 0,
};

/**
 * The engine's word that a turn was asked for, and later that it ended. A
 * session's word is from mid-turn unless `session` says otherwise.
 */
function turnEvent(
  type: "thread.turn-start-requested" | "thread.session-set" | "thread.turn-completed",
  session?: OrchestrationSession,
): OrchestrationEvent {
  const base = {
    sequence: 1,
    eventId: EventId.make(`event-${type}`),
    aggregateKind: "thread",
    aggregateId: THREAD_ID,
    occurredAt: NOW_ISO,
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
  } as const;
  switch (type) {
    case "thread.turn-start-requested":
      return {
        ...base,
        type,
        payload: {
          threadId: THREAD_ID,
          messageId: MessageId.make("message-1"),
          runtimeMode: "full-access",
          interactionMode: "default",
          createdAt: NOW_ISO,
        },
      };
    case "thread.session-set":
      return {
        ...base,
        type,
        payload: {
          threadId: THREAD_ID,
          session: session ?? {
            threadId: THREAD_ID,
            status: "running",
            providerName: null,
            runtimeMode: "full-access",
            activeTurnId: RUNNING_TURN.turnId,
            lastError: null,
            updatedAt: NOW_ISO,
          },
        },
      };
    case "thread.turn-completed":
      return {
        ...base,
        type,
        payload: {
          threadId: THREAD_ID,
          turnId: RUNNING_TURN.turnId,
          state: "completed",
          completedAt: NOW_ISO,
        },
      };
  }
}

/** Where a thread with a checkout of its own works, which is how a status read names it. */
function worktree(name: string): string {
  return `/repos/widgets-${name}`;
}

/** One of several threads, each in its own checkout so their reads can be told apart. */
function threadIn(
  name: string,
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return thread({ id: ThreadId.make(name), worktreePath: worktree(name), ...overrides });
}

/** A read of the host that stays open until the test lets it go. */
function heldRead() {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { held, release };
}

function makeSnapshotQuery(input: {
  readonly readThreads: () => readonly OrchestrationThreadShell[];
  readonly projects: readonly OrchestrationProjectShell[];
  /** Told of every read of the whole shell, which is what a sweep lists its threads from. */
  readonly onShellSnapshot: () => void;
  readonly projectReads: ProjectId[];
  /** Told of every read of one thread, which is how a look starts. */
  readonly onThreadRead: () => void;
}): ProjectionSnapshotQueryShape {
  const shellSnapshot = () => {
    input.onShellSnapshot();
    return {
      snapshotSequence: 1,
      projects: input.projects.map((project) => ({ ...project, repositoryIdentity: null })),
      threads: [...input.readThreads()],
      updatedAt: NOW_ISO,
    };
  };
  return {
    getProjectCatalog: () => Effect.die("unused"),
    getCommandReadModel: () => Effect.die("unused"),
    getSnapshot: () => Effect.die("unused"),
    listRunningWorkflowRuns: () => Effect.succeed([]),
    listArchivedThreadsLiveState: () => Effect.succeed([]),
    getShellSnapshot: (options) => {
      expect(options?.includeRepositoryIdentities).toBe(false);
      return Effect.sync(shellSnapshot);
    },
    getArchivedShellSnapshot: () => Effect.die("unused"),
    getSnapshotSequence: () => Effect.succeed({ snapshotSequence: 1 }),
    getCounts: () => Effect.die("unused"),
    getActiveProjectByWorkspaceRoot: () => Effect.succeed(Option.none()),
    isProjectPhoneAlertsMuted: () => Effect.succeed(false),
    listProjectShells: () => Effect.die("unused"),
    getProjectShellById: (projectId) =>
      Effect.sync(() => {
        input.projectReads.push(projectId);
        return Option.fromUndefinedOr(input.projects.find((project) => project.id === projectId));
      }),
    getFirstActiveThreadIdByProjectId: () => Effect.succeed(Option.none()),
    getThreadCheckpointContext: () => Effect.succeed(Option.none()),
    getFullThreadDiffContext: () => Effect.succeed(Option.none()),
    listThreadDiffStatBaselines: () => Effect.succeed([]),
    listThreadTurnOverlapsSince: () => Effect.succeed([]),
    listThreadIdsWithOpenAgentRequests: () => Effect.succeed([]),
    listClaimedSettingsChanges: () => Effect.succeed([]),
    listSecretRequests: () => Effect.succeed([]),
    listThreadShells: () => Effect.succeed([]),
    getThreadShellById: (threadId) =>
      Effect.sync(() => {
        input.onThreadRead();
        return Option.fromUndefinedOr(input.readThreads().find((thread) => thread.id === threadId));
      }),
    getTurnActivities: () => Effect.succeed([]),
    getThreadMessage: () => Effect.succeed(Option.none()),
    hasAssistantMessageForTurn: () => Effect.succeed(false),
    getThreadIngestionContext: () => Effect.succeed(Option.none()),
    listThreadsWithMove: () => Effect.succeed([]),
    isThreadWorkspacePathInUse: () => Effect.succeed(false),
    getThreadDetailById: () => Effect.succeed(Option.none()),
  };
}

describe("PullRequestAutomationWatcher", () => {
  let runtime: ManagedRuntime.ManagedRuntime<PullRequestAutomationWatcher, unknown> | null = null;

  afterEach(async () => {
    if (runtime) {
      await runtime.dispose();
    }
    runtime = null;
  });

  async function createHarness(input: {
    readonly threads: readonly OrchestrationThreadShell[];
    readonly projects?: readonly OrchestrationProjectShell[];
    readonly script: HostScript;
    readonly sweepIntervalMs?: number;
    readonly inMotionIntervalMs?: number;
    readonly pushWaitMs?: number;
    /** Keeps the status read of one checkout open until the promise it answers settles. */
    readonly holdStatusRead?: (cwd: string) => Promise<void> | undefined;
    /** Runs as the watcher picks an event up, just before it acts on it. */
    readonly onEventHeard?: () => void;
    /** The gate the watcher shares with moves; its own when absent. */
    readonly gate?: ThreadActionGateShape;
    readonly settings?: Parameters<typeof ServerSettingsService.layerTest>[0];
  }) {
    let script = input.script;
    let detailFailed = false;
    let threads = input.threads;
    const projectReads: ProjectId[] = [];
    let snapshotReads = 0;
    let threadReads = 0;
    // The checkout of every status read, in order: one per look at a thread.
    const statusReads: string[] = [];
    const domainEvents = Effect.runSync(Queue.unbounded<OrchestrationEvent>());
    const dispatched: Array<Extract<OrchestrationCommand, { type: "thread.turn.start" }>> = [];
    // Everything else the watcher dispatches: switches turned off, timeline notes.
    const commands: OrchestrationCommand[] = [];
    const actions: PullRequestActionInput[] = [];

    const orchestrationEngine: OrchestrationEngineShape = {
      readEvents: () => Stream.empty,
      readThreadEvents: () => Effect.succeed([]),
      getCommandReceipt: () => Effect.succeed(Option.none()),
      dispatch: (command) => {
        if (
          command.type === "thread.pull-request-automation.set" ||
          command.type === "thread.activity.append"
        ) {
          return Effect.sync(() => {
            commands.push(command);
            return { sequence: commands.length };
          });
        }
        if (command.type !== "thread.turn.start") {
          return Effect.die(`Unexpected command: ${command.type}`);
        }
        return Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length };
        });
      },
      streamDomainEvents: Stream.fromQueue(domainEvents).pipe(
        Stream.tap(() => Effect.sync(() => input.onEventHeard?.())),
      ),
      subscribeDomainEvents: Effect.succeed(Stream.empty),
    };

    const gitManager: GitManagerShape = {
      status: () => Effect.die("unused"),
      localStatus: () => Effect.die("unused"),
      remoteStatus: ({ cwd }) =>
        Effect.suspend(() => {
          statusReads.push(cwd);
          const held = input.holdStatusRead?.(cwd);
          return held === undefined ? Effect.void : Effect.promise(() => held);
        }).pipe(
          Effect.map(() =>
            script.remoteAt !== undefined && cwd in script.remoteAt
              ? (script.remoteAt[cwd] ?? null)
              : script.remote,
          ),
        ),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
      resolvePullRequest: () => Effect.die("unused"),
      preparePullRequestThread: () => Effect.die("unused"),
      runStackedAction: () => Effect.die("unused"),
      inspectForcePush: () => Effect.die("unused"),
      generateCommitMessage: () => Effect.die("unused"),
      preparePullRequestDraft: () => Effect.die("unused"),
      generatePullRequestDraft: () => Effect.die("unused"),
    };

    const pullRequestService: PullRequestServiceShape = {
      list: () => Effect.die("unused"),
      lookup: () => Effect.die("unused"),
      // The host answers for the pull request that was asked for, as the
      // script says one looks.
      detail: ({ host, repository, number }) =>
        Effect.suspend(() => {
          if (detailFailed) {
            return Effect.fail(
              new PullRequestServiceError({
                operation: "detail",
                detail: "HTTP 504 Gateway Timeout",
              }),
            );
          }
          return Effect.succeed({
            ...script.detail,
            ...(host !== undefined ? { host } : {}),
            repository,
            number,
            url:
              script.detail.provider === "gitlab"
                ? `https://${host ?? "gitlab.com"}/${script.renamedTo ?? repository}/-/merge_requests/${number}`
                : script.detail.provider === "bitbucket"
                  ? `https://${host ?? "bitbucket.org"}/${script.renamedTo ?? repository}/pull-requests/${number}`
                  : script.detail.provider === "azure-devops"
                    ? (() => {
                        const parts = (script.renamedTo ?? repository).split("/");
                        return parts.length === 3
                          ? `https://${host ?? "dev.azure.com"}/${parts[0]}/${parts[1]}/_git/${parts[2]}/pullrequest/${number}`
                          : `https://${host ?? "dev.azure.com"}/${script.renamedTo ?? repository}/pullrequest/${number}`;
                      })()
                    : script.detail.provider === "gitea"
                      ? `https://${host ?? "codeberg.org"}/${script.renamedTo ?? repository}/pulls/${number}`
                      : `https://${host ?? "github.com"}/${script.renamedTo ?? repository}/pull/${number}`,
          });
        }),
      activity: () =>
        Effect.suspend(() =>
          script.activity === "fail"
            ? Effect.fail(
                new PullRequestServiceError({
                  operation: "activity",
                  detail: "HTTP 503 Service Unavailable",
                }),
              )
            : Effect.succeed(script.activity),
        ),
      diff: () => Effect.die("unused"),
      setFileViewed: () => Effect.die("unused"),
      comment: () => Effect.die("unused"),
      runAction: (action) =>
        Effect.suspend(() => {
          actions.push(action);
          if (!script.merge) {
            return Effect.die("unexpected merge");
          }
          const merged = script.merge();
          if (script.detailAfterMerge === "fail") {
            detailFailed = true;
          } else if (script.detailAfterMerge) {
            script = { ...script, detail: script.detailAfterMerge };
          }
          return merged.pipe(Effect.map((result) => ({ ...result, isDraft: false })));
        }),
      submitReview: () => Effect.die("unused"),
      replyToThread: () => Effect.die("unused"),
      setThreadResolution: () => Effect.die("unused"),
      setReaction: () => Effect.die("unused"),
      update: () => Effect.die("unused"),
      updateComment: () => Effect.die("unused"),
      reviewerCandidates: () => Effect.die("unused"),
      requestReviewers: () => Effect.die("unused"),
    };

    const layer = makePullRequestAutomationWatcherLive({
      sweepIntervalMs: input.sweepIntervalMs ?? 60_000,
      ...(input.inMotionIntervalMs === undefined
        ? {}
        : { inMotionIntervalMs: input.inMotionIntervalMs }),
      ...(input.pushWaitMs === undefined ? {} : { pushWaitMs: input.pushWaitMs }),
    }).pipe(
      Layer.provideMerge(
        Layer.succeed(
          ProjectionSnapshotQuery,
          makeSnapshotQuery({
            readThreads: () => threads,
            projectReads,
            onShellSnapshot: () => {
              snapshotReads += 1;
            },
            onThreadRead: () => {
              threadReads += 1;
            },
            projects: input.projects ?? [project()],
          }),
        ),
      ),
      Layer.provideMerge(Layer.succeed(OrchestrationEngineService, orchestrationEngine)),
      Layer.provideMerge(Layer.succeed(GitManager, gitManager)),
      Layer.provideMerge(
        Layer.mock(GitWorkflowService)({
          listWorktrees: () =>
            script.worktrees === null
              ? Effect.die(new Error("git worktree list failed"))
              : Effect.sync(
                  () => script.worktrees ?? [{ path: "/repos/widgets", branch: "fix-the-widget" }],
                ),
        }),
      ),
      Layer.provideMerge(Layer.succeed(PullRequestService, pullRequestService)),
      Layer.provideMerge(Layer.succeed(ThreadActionGate, input.gate ?? makeThreadActionGate())),
      Layer.provideMerge(ServerSettingsService.layerTest(input.settings)),
    );
    runtime = ManagedRuntime.make(layer);
    const watcher = await runtime.runPromise(Effect.service(PullRequestAutomationWatcher));
    const sweep = () => runtime!.runPromise(watcher.sweepNow());
    const setScript = (next: HostScript) => {
      script = next;
    };
    const setThreads = (next: readonly OrchestrationThreadShell[]) => {
      threads = next;
    };
    /** Starts the watcher's own loops, as the server does, and answers how to stop them. */
    const start = async () => {
      const scope = await runtime!.runPromise(Scope.make("sequential"));
      await runtime!.runPromise(watcher.start().pipe(Scope.provide(scope)));
      return () => runtime!.runPromise(Scope.close(scope, Exit.void));
    };
    const emit = (event: OrchestrationEvent) => Effect.runSync(Queue.offer(domainEvents, event));
    return {
      actions,
      commands,
      dispatched,
      emit,
      setScript,
      setThreads,
      snapshotReads: () => snapshotReads,
      projectReads,
      start,
      statusReads,
      sweep,
      threadReads: () => threadReads,
    };
  }

  it("resolves identity once per selected project and skips unwatched projects", async () => {
    const other = project({ id: ProjectId.make("other"), workspaceRoot: "/repos/other" });
    const off = thread({ projectId: other.id, pullRequestAutoFix: false });
    const { projectReads, setThreads, sweep, statusReads } = await createHarness({
      projects: [project(), other],
      threads: [off],
      script: { remote: OPEN_PULL_REQUEST, detail: detail([]), activity: activity([]) },
    });
    await sweep();
    expect(projectReads).toEqual([]);
    setThreads([off, threadIn("one"), threadIn("two")]);
    await sweep();
    expect(projectReads).toEqual([PROJECT_ID]);
    expect(statusReads).toEqual([worktree("one"), worktree("two")]);
  });

  it("skips individual thread reads for a watched project without a repository identity", async () => {
    const { projectReads, sweep, threadReads, statusReads } = await createHarness({
      projects: [project({ repositoryIdentity: null })],
      threads: [threadIn("one"), threadIn("two")],
      script: { remote: OPEN_PULL_REQUEST, detail: detail([]), activity: activity([]) },
    });
    await sweep();
    expect(projectReads).toEqual([PROJECT_ID]);
    expect(threadReads()).toBe(0);
    expect(statusReads).toEqual([]);
  });

  it("records a baseline on first sight and starts nothing", async () => {
    const { dispatched, sweep } = await createHarness({
      threads: [thread()],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: detail([FAILING_CHECK]),
        activity: activity([reviewerComment("c1", "Already said this")]),
      },
    });

    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
  });

  it("sends a check already failing to the agent as soon as the switch comes on", async () => {
    const { dispatched, emit, setThreads, snapshotReads, start } = await createHarness({
      threads: [thread({ pullRequestAutoFix: false })],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: detail([FAILING_CHECK]),
        activity: activity([reviewerComment("c1", "Already answered")]),
      },
    });
    const stop = await start();
    try {
      // Starting sweeps once and finds nothing armed; the next sweep is a minute away.
      await vi.waitFor(() => expect(snapshotReads()).toBe(1));
      setThreads([thread()]);
      emit(switchedOn({ autoFix: true }));
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      // The failing check, but not a remark made before the switch came on.
      expect(dispatched[0]?.message.text).toContain("These checks failed:\n- typecheck");
      expect(dispatched[0]?.message.text).not.toContain("Already answered");
    } finally {
      await stop();
    }
  });

  it("answers a switch coming on with a look at that thread alone, ahead of the rest of a sweep", async () => {
    const others = [threadIn("a"), threadIn("b"), threadIn("c")];
    const { held, release } = heldRead();
    const { dispatched, emit, setThreads, start, statusReads } = await createHarness({
      threads: [...others, threadIn("late", { pullRequestAutoFix: false })],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: detail([FAILING_CHECK]),
        activity: activity(),
      },
      holdStatusRead: (cwd) => (cwd === worktree("a") ? held : undefined),
      // The sweep's look in flight is let go only as the switch is heard, so
      // the switch is waiting on it by the time the sweep could move on.
      onEventHeard: release,
    });
    const stop = await start();
    try {
      // Starting sweeps every armed thread, and this sweep is still on its first.
      await vi.waitFor(() => expect(statusReads).toEqual([worktree("a")]));
      setThreads([...others, threadIn("late")]);
      emit(switchedOn({ autoFix: true }, ThreadId.make("late")));
      await vi.waitFor(() => expect(statusReads).toHaveLength(4));
      // Its own thread next, read once; the others are not read again to get to it.
      expect(statusReads).toEqual([worktree("a"), worktree("late"), worktree("b"), worktree("c")]);
      expect(dispatched.map((command) => command.threadId)).toEqual([ThreadId.make("late")]);
    } finally {
      await stop();
    }
  });

  it("looks at a thread as its turn ends, not at the next sweep", async () => {
    let heard = 0;
    const { dispatched, emit, setScript, start, statusReads } = await createHarness({
      threads: [thread()],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity(),
      },
      onEventHeard: () => {
        heard += 1;
      },
    });
    const stop = await start();
    try {
      // Starting sweeps once; the next sweep is a minute away.
      await vi.waitFor(() => expect(statusReads).toHaveLength(1));
      emit(turnEvent("thread.turn-start-requested"));
      // A check fails while the agent works, and is still failing when it is done.
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([FAILING_CHECK]),
        activity: activity(),
      });
      emit(turnEvent("thread.turn-completed"));
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      expect(dispatched[0]?.message.text).toContain("These checks failed:\n- typecheck");

      // A turn ends over several events, and it is looked at once for all of
      // them, even where word from mid-turn is only picked up after its end.
      emit(turnEvent("thread.session-set"));
      emit(turnEvent("thread.turn-completed"));
      await vi.waitFor(() => expect(heard).toBe(4));
      expect(statusReads).toHaveLength(2);
    } finally {
      await stop();
    }
  });

  it("answers a switch that came on mid-turn as soon as the turn ends", async () => {
    const working = thread({ pullRequestAutoFix: false, latestTurn: RUNNING_TURN });
    const { dispatched, emit, setThreads, snapshotReads, start, statusReads, threadReads } =
      await createHarness({
        threads: [working],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: detail([FAILING_CHECK]),
          activity: activity(),
        },
      });
    const stop = await start();
    try {
      await vi.waitFor(() => expect(snapshotReads()).toBe(1));
      setThreads([{ ...working, pullRequestAutoFix: true }]);
      emit(switchedOn({ autoFix: true }));
      // The switch has its answer once the thread was read: nothing yet, the agent is working.
      await vi.waitFor(() => expect(threadReads()).toBe(1));
      expect(statusReads).toEqual([]);

      setThreads([thread()]);
      emit(turnEvent("thread.turn-completed"));
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      // The check that was already failing when the box was ticked.
      expect(dispatched[0]?.message.text).toContain("These checks failed:\n- typecheck");
    } finally {
      await stop();
    }
  });

  it("sends a failure only once the background work the agent waits on is over", async () => {
    const { dispatched, emit, setScript, setThreads, start, statusReads, threadReads } =
      await createHarness({
        threads: [thread()],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: detail([PASSING_CHECK]),
          activity: activity(),
        },
      });
    const stop = await start();
    try {
      // Starting sweeps once and records the passing check.
      await vi.waitFor(() => expect(statusReads).toHaveLength(1));
      emit(turnEvent("thread.turn-start-requested"));
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([FAILING_CHECK]),
        activity: activity(),
      });
      // The agent ends its turn on a test run it will wake up for, which may
      // well be about this failure.
      setThreads([thread({ session: AWAITING_BACKGROUND })]);
      const readsBefore = threadReads();
      emit(turnEvent("thread.session-set", AWAITING_BACKGROUND));
      // Read as its turn ended, and once more by the look that found it waiting.
      await vi.waitFor(() => expect(threadReads()).toBe(readsBefore + 2));
      expect(dispatched).toEqual([]);
      expect(statusReads).toHaveLength(1);

      setThreads([thread({ session: BACKGROUND_DONE })]);
      emit(turnEvent("thread.session-set", BACKGROUND_DONE));
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      expect(dispatched[0]?.message.text).toContain("These checks failed:\n- typecheck");
      // The host was read again only as the run ended.
      expect(statusReads).toHaveLength(2);
    } finally {
      await stop();
    }
  });

  it("does not send the agent after an older commit's checks while the host has yet to see a push", async () => {
    const pushed = { ...OPEN_PULL_REQUEST, upstreamHeadSha: "pushed" };
    const { setScript, sweep } = await createHarness({
      threads: [thread()],
      script: {
        remote: { ...OPEN_PULL_REQUEST, upstreamHeadSha: "before" },
        detail: { ...detail([PASSING_CHECK]), headSha: "before" },
        activity: activity(),
      },
    });

    await sweep();
    // A check failed while the agent worked, and it pushed a fix. The host
    // still answers for the commit before the push.
    setScript({
      remote: pushed,
      detail: { ...detail([FAILING_CHECK]), headSha: "before" },
      activity: activity(),
    });
    expect(await sweep()).toBe(0);

    // Once the host has the push, a check failing on it is news.
    setScript({
      remote: pushed,
      detail: { ...detail([FAILING_CHECK]), headSha: "pushed" },
      activity: activity(),
    });
    expect(await sweep()).toBe(1);
  });

  it("believes the host again when it stays a commit apart from the checkout for longer than a push takes", async () => {
    const { setScript, sweep } = await createHarness({
      threads: [thread()],
      script: {
        remote: { ...OPEN_PULL_REQUEST, upstreamHeadSha: "before" },
        detail: { ...detail([PASSING_CHECK]), headSha: "before" },
        activity: activity(),
      },
      pushWaitMs: 20,
    });

    await sweep();
    // Someone else pushed, and this checkout's fetch keeps failing: it still
    // has the branch where it was, and that is not the host being behind.
    setScript({
      remote: { ...OPEN_PULL_REQUEST, upstreamHeadSha: "before" },
      detail: { ...detail([FAILING_CHECK]), headSha: "theirs" },
      activity: activity(),
    });
    expect(await sweep()).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(await sweep()).toBe(1);
  });

  it("starts a turn when a passing check begins to fail", async () => {
    const { dispatched, setScript, sweep } = await createHarness({
      threads: [thread()],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity(),
      },
    });

    await sweep();
    setScript({
      remote: OPEN_PULL_REQUEST,
      detail: detail([FAILING_CHECK]),
      activity: activity(),
    });

    expect(await sweep()).toBe(1);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.commandId).toContain(`pull-request-auto-fix:${THREAD_ID}:`);
    expect(dispatched[0]?.threadId).toBe(THREAD_ID);
    expect(dispatched[0]?.message.text).toBe(
      [
        `Pull request #${PR_NUMBER} on ${REPOSITORY} needs attention.`,
        "",
        "These checks failed:",
        "- typecheck (https://github.com/acme/widgets/runs/1)",
        "",
        "Fix what needs fixing, run the project's checks, commit on this branch, and push so the pull request updates.",
      ].join("\n"),
    );
    // Whoever writes a workflow names its checks, so the names are not the user's words.
    expect(pastedTextsIn(dispatched[0]!.message.text, dispatched[0]!.pastedRanges)).toEqual([
      "These checks failed:\n- typecheck (https://github.com/acme/widgets/runs/1)",
    ]);

    // The same failure is not news twice.
    expect(await sweep()).toBe(0);
    expect(dispatched).toHaveLength(1);
  });

  it("starts a turn for a new comment from someone else, once", async () => {
    const { dispatched, setScript, sweep } = await createHarness({
      threads: [thread()],
      script: { remote: OPEN_PULL_REQUEST, detail: detail([]), activity: activity() },
    });

    await sweep();
    setScript({
      remote: OPEN_PULL_REQUEST,
      detail: detail([]),
      activity: activity([reviewerComment("c1", "This leaks.")]),
    });

    expect(await sweep()).toBe(1);
    expect(dispatched[0]?.message.text).toContain("New review comments:");
    expect(dispatched[0]?.message.text).toContain("dana wrote:\n> This leaks.");
    // Somebody else's words: the agent must not read them as the user's.
    expect(pastedTextsIn(dispatched[0]!.message.text, dispatched[0]!.pastedRanges)).toEqual([
      "New review comments:\ndana wrote:\n> This leaks.",
    ]);

    expect(await sweep()).toBe(0);
    expect(dispatched).toHaveLength(1);
  });

  it("starts nothing for an archived or disarmed thread", async () => {
    const { dispatched, setScript, sweep } = await createHarness({
      threads: [
        thread({ id: ThreadId.make("archived"), archivedAt: NOW_ISO }),
        thread({ id: ThreadId.make("disarmed"), pullRequestAutoFix: false }),
      ],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity(),
      },
    });

    await sweep();
    setScript({
      remote: OPEN_PULL_REQUEST,
      detail: detail([FAILING_CHECK]),
      activity: activity(),
    });

    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);
  });

  const MERGED_PULL_REQUEST: VcsStatusRemoteResult = {
    ...OPEN_PULL_REQUEST,
    pr: { ...OPEN_PULL_REQUEST.pr!, state: "merged" },
  };

  it("leaves a thread whose pull request is finished alone until the thread changes", async () => {
    const { setScript, setThreads, statusReads, sweep } = await createHarness({
      threads: [thread()],
      // None found is not rested on: a lookup the host did not answer reads the same.
      script: {
        remote: { ...OPEN_PULL_REQUEST, pr: null },
        detail: detail([PASSING_CHECK]),
        activity: activity(),
      },
    });

    await sweep();
    await sweep();
    expect(statusReads).toHaveLength(2);

    setScript({
      remote: MERGED_PULL_REQUEST,
      detail: detail([PASSING_CHECK]),
      activity: activity(),
    });
    await sweep();
    await sweep();
    expect(statusReads).toHaveLength(3);

    // A turn, a switch, a move to another branch: any change ends the rest at once.
    setThreads([thread({ branch: "another-branch" })]);
    await sweep();
    expect(statusReads).toHaveLength(4);
  });

  it("does not rest on a closed pull request the host says is open again", async () => {
    const { statusReads, sweep } = await createHarness({
      threads: [thread()],
      script: {
        // What the checkout last saw of it, from before it was reopened.
        remote: { ...OPEN_PULL_REQUEST, pr: { ...OPEN_PULL_REQUEST.pr!, state: "closed" } },
        detail: detail([PASSING_CHECK]),
        activity: activity(),
      },
    });

    await sweep();
    await sweep();
    expect(statusReads).toHaveLength(2);
  });

  it("looks at a resting thread again once its rest is over", async () => {
    const { statusReads, sweep } = await createHarness({
      // Touched just now, so its rest is as short as it gets: one sweep interval.
      threads: [thread({ updatedAt: new Date().toISOString() })],
      script: {
        remote: MERGED_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity(),
      },
      sweepIntervalMs: 20,
    });

    await sweep();
    await new Promise((resolve) => setTimeout(resolve, 40));
    // In case the pull request was reopened, or another opened on the branch.
    await sweep();
    expect(statusReads).toHaveLength(2);
  });

  it("waits out a busy thread without forgetting what it had already seen", async () => {
    const { dispatched, setScript, setThreads, sweep } = await createHarness({
      threads: [thread()],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity(),
      },
    });

    await sweep();
    // The check fails while a turn is running, so this sweep does nothing --
    // and must not re-baseline the failure away.
    setThreads([
      thread({
        latestTurn: {
          turnId: TurnId.make("turn-1"),
          state: "running",
          requestedAt: NOW_ISO,
          startedAt: NOW_ISO,
          completedAt: null,
          assistantMessageId: null,
        },
      }),
    ]);
    setScript({
      remote: OPEN_PULL_REQUEST,
      detail: detail([FAILING_CHECK]),
      activity: activity(),
    });
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);

    setThreads([thread()]);
    expect(await sweep()).toBe(1);
  });

  it("does not start a turn on top of a message the user sent while the host was being read", async () => {
    const { dispatched, setScript, setThreads, sweep } = await createHarness({
      threads: [thread()],
      script: { remote: OPEN_PULL_REQUEST, detail: detail([PASSING_CHECK]), activity: activity() },
    });

    await sweep();
    setScript({
      remote: OPEN_PULL_REQUEST,
      // The user sends a message of their own while the watcher reads the host.
      get detail() {
        setThreads([thread({ latestTurn: RUNNING_TURN })]);
        return detail([FAILING_CHECK]);
      },
      activity: activity(),
    });
    expect(await sweep()).toBe(0);
    expect(dispatched).toEqual([]);

    // Once that turn is over, the failure is still news.
    setThreads([thread()]);
    setScript({ remote: OPEN_PULL_REQUEST, detail: detail([FAILING_CHECK]), activity: activity() });
    expect(await sweep()).toBe(1);
  });

  it("looks at each thread of a sweep as it stands by then, not as it was when the sweep began", async () => {
    // Waiting to merge with a check failing, which is given up on unless the thread is fixing it.
    const merging = threadIn("merging", {
      pullRequestAutoFix: false,
      pullRequestAutoMerge: "squash",
    });
    const { held, release } = heldRead();
    const { commands, setThreads, statusReads, sweep } = await createHarness({
      threads: [threadIn("a"), merging],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: mergeable([FAILING_CHECK]),
        activity: activity(),
      },
      holdStatusRead: (cwd) => (cwd === worktree("a") ? held : undefined),
    });

    const sweeping = sweep();
    await vi.waitFor(() => expect(statusReads).toEqual([worktree("a")]));
    // The fixing switch comes on while the sweep is still on the thread before.
    setThreads([threadIn("a"), { ...merging, pullRequestAutoFix: true }]);
    release();
    await sweeping;

    expect(statusReads).toEqual([worktree("a"), worktree("merging")]);
    expect(commands).toEqual([]);
  });

  it("looks again soon while checks run, so a failure reaches the agent before the next sweep", async () => {
    const { dispatched, setScript, snapshotReads, start } = await createHarness({
      threads: [thread()],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: { ...detail([PENDING_CHECK]), checksState: "pending" },
        activity: activity(),
      },
      inMotionIntervalMs: 10,
    });
    const stop = await start();
    try {
      await vi.waitFor(() => expect(snapshotReads()).toBeGreaterThan(1));
      // The next full sweep is a minute away; only the quicker look can see this.
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([FAILING_CHECK]),
        activity: activity(),
      });
      await vi.waitFor(() => expect(dispatched).toHaveLength(1));
      expect(dispatched[0]?.message.text).toContain("These checks failed:\n- typecheck");

      // Settled checks go back to the slow pace: nothing is read in between.
      const reads = snapshotReads();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(snapshotReads()).toBe(reads);
    } finally {
      await stop();
    }
  });

  it("gives up the quicker look while the thread is busy", async () => {
    const { setThreads, snapshotReads, start } = await createHarness({
      threads: [thread()],
      script: {
        remote: OPEN_PULL_REQUEST,
        detail: { ...detail([PENDING_CHECK]), checksState: "pending" },
        activity: activity(),
      },
      inMotionIntervalMs: 10,
    });
    const stop = await start();
    try {
      await vi.waitFor(() => expect(snapshotReads()).toBeGreaterThan(1));
      // A turn that runs for hours, or waits on the user, must not keep the
      // quicker look reading all that time.
      setThreads([thread({ latestTurn: RUNNING_TURN })]);
      const reads = snapshotReads();
      await vi.waitFor(() => expect(snapshotReads()).toBeGreaterThan(reads));
      const settled = snapshotReads();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(snapshotReads()).toBe(settled);
    } finally {
      await stop();
    }
  });

  describe("merge queue failures", () => {
    const outOfQueue = { ...detail([PASSING_CHECK]), mergeQueue: { position: null } };
    const givenBack: HostScript = {
      remote: OPEN_PULL_REQUEST,
      detail: {
        ...outOfQueue,
        mergeQueue: {
          position: null,
          removal: {
            id: "RFMQE_1",
            removedAt: NOW_ISO,
            failedChecks: [{ ...FAILING_CHECK, name: "Browser Test" }],
          },
        },
      },
      activity: activity(),
      merge: () => Effect.succeed({ state: "open" }),
    };
    const ended = (requestedAt: string, state: "completed" | "interrupted" | "error") =>
      thread({
        latestTurn: {
          turnId: TurnId.make("turn-fix"),
          state,
          requestedAt,
          startedAt: requestedAt,
          completedAt: requestedAt,
          assistantMessageId: null,
        },
      });

    /** A harness whose pull request the queue has just given back, already sent to the agent. */
    async function handedToAgent() {
      const harness = await createHarness({
        threads: [thread()],
        script: { remote: OPEN_PULL_REQUEST, detail: outOfQueue, activity: activity() },
      });
      await harness.sweep();
      harness.setScript(givenBack);
      expect(await harness.sweep()).toBe(1);
      return { ...harness, requestedAt: harness.dispatched[0]?.createdAt ?? NOW_ISO };
    }

    it("sends the agent what failed, then queues it again once its turn is over", async () => {
      const { actions, commands, dispatched, requestedAt, setThreads, sweep } =
        await handedToAgent();
      expect(dispatched[0]?.message.text).toContain(
        "The merge queue took it out because these checks failed when it was merged with the latest main:\n- Browser Test",
      );

      // Before the turn is on record, and after one that failed, the agent
      // has not looked, so nothing is queued.
      await sweep();
      setThreads([ended(requestedAt, "error")]);
      await sweep();
      expect(actions).toEqual([]);

      setThreads([ended(requestedAt, "completed")]);
      await sweep();
      expect(actions).toEqual([
        {
          projectId: PROJECT_ID,
          host: "github.com",
          repository: REPOSITORY,
          number: PR_NUMBER,
          action: "enable-auto-merge",
        },
      ]);
      expect(commands.at(-1)).toMatchObject({
        activity: { tone: "info", kind: "pull-request.auto-merge.requeued" },
      });

      // Once per removal: the same one is neither sent nor queued twice.
      expect(await sweep()).toBe(0);
      expect(actions).toHaveLength(1);
    });

    it("does not queue it again once the switch went off while the host was being read", async () => {
      const { actions, requestedAt, setScript, setThreads, sweep } = await handedToAgent();
      setThreads([ended(requestedAt, "completed")]);
      setScript({
        ...givenBack,
        // The user turns fixing off while the watcher reads the host.
        get detail() {
          setThreads([{ ...ended(requestedAt, "completed"), pullRequestAutoFix: false }]);
          return givenBack.detail;
        },
      });

      await sweep();
      expect(actions).toEqual([]);
    });
  });

  it("stops starting turns once the per-pull-request cap is reached", async () => {
    const { dispatched, setScript, sweep } = await createHarness({
      threads: [thread()],
      script: { remote: OPEN_PULL_REQUEST, detail: detail([]), activity: activity() },
    });

    await sweep();
    // A fresh comment each sweep: without the cap this would fire every time.
    for (let index = 1; index <= 5; index += 1) {
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([]),
        activity: activity(
          Array.from({ length: index }, (_unused, position) =>
            reviewerComment(`c${position + 1}`, `Remark ${position + 1}`),
          ),
        ),
      });
      await sweep();
    }

    expect(dispatched).toHaveLength(3);
  });

  describe("pull requests held by number", () => {
    const LINT_FOLDER = worktree("lint");
    const LINKED_URL = `https://github.com/${REPOSITORY}/pull/294`;

    /** The thread, holding pull request #294 by number with the switches given. */
    const holding = (
      switches: { readonly autoFix?: boolean; readonly autoMerge?: PullRequestMergeMethod } = {},
    ) =>
      thread({
        pullRequestAutoFix: false,
        linkedPullRequests: [
          {
            number: 294,
            url: LINKED_URL,
            autoFix: switches.autoFix ?? true,
            autoMerge: switches.autoMerge ?? null,
          },
        ],
      });

    /**
     * The host and the checkouts: the thread's own on its branch, and #294's
     * branch in a folder of its own whose read names `checkoutPr` (#294 itself
     * unless given).
     */
    const elsewhere = (input: {
      readonly checks: readonly PullRequestCheck[];
      readonly aheadCount?: number;
      readonly checkoutPr?: { readonly number: number; readonly url: string };
      /** The local branch #294 is checked out on, `fix-lint` by default. */
      readonly localBranch?: string;
      /** The list of checkouts could not be read, which git answers with none. */
      readonly listFailed?: true;
    }): HostScript => ({
      remote: OPEN_PULL_REQUEST,
      remoteAt: {
        [LINT_FOLDER]: {
          ...OPEN_PULL_REQUEST,
          aheadCount: input.aheadCount ?? 0,
          pr: {
            ...OPEN_PULL_REQUEST.pr!,
            number: input.checkoutPr?.number ?? 294,
            url: input.checkoutPr?.url ?? LINKED_URL,
            headRef: "fix-lint",
          },
        },
      },
      worktrees: input.listFailed
        ? []
        : [
            { path: "/repos/widgets", branch: "fix-the-widget" },
            { path: LINT_FOLDER, branch: input.localBranch ?? "fix-lint" },
          ],
      detail: { ...mergeable(input.checks), headBranch: "fix-lint" },
      activity: activity(),
      merge: () => Effect.succeed({ state: "merged" }),
    });

    it("fixes one in the folder its branch is checked out in, as soon as its switch comes on", async () => {
      const { dispatched, emit, setThreads, snapshotReads, start } = await createHarness({
        threads: [holding({ autoFix: false })],
        script: elsewhere({ checks: [FAILING_CHECK] }),
      });
      const stop = await start();
      try {
        await vi.waitFor(() => expect(snapshotReads()).toBe(1));
        setThreads([holding()]);
        emit(switchedOn({ autoFix: true, pullRequestNumber: 294 }));
        await vi.waitFor(() => expect(dispatched).toHaveLength(1));
        const text = dispatched[0]?.message.text;
        expect(text).toContain("Pull request #294 on acme/widgets needs attention.");
        expect(text).toContain("These checks failed:\n- typecheck");
        expect(text).toContain(
          `Its branch, \`fix-lint\`, is checked out at \`${LINT_FOLDER}\`, not in this thread's folder.`,
        );
      } finally {
        await stop();
      }
    });

    it("names no folder whose own read is another pull request on a branch of the same name", async () => {
      // A branch on a fork can share its name with one checked out here.
      const { dispatched, setScript, sweep } = await createHarness({
        threads: [holding()],
        script: elsewhere({
          checks: [PASSING_CHECK],
          checkoutPr: { number: 77, url: `https://github.com/${REPOSITORY}/pull/77` },
        }),
      });
      await sweep();
      setScript(
        elsewhere({
          checks: [FAILING_CHECK],
          checkoutPr: { number: 77, url: `https://github.com/${REPOSITORY}/pull/77` },
        }),
      );
      expect(await sweep()).toBe(1);
      expect(dispatched[0]?.message.text).not.toContain(LINT_FOLDER);
      expect(dispatched[0]?.message.text).toContain(
        "Its branch is `fix-lint`. Work in the folder it is checked out in",
      );
    });

    it("goes by what the thread's checkout reads, not the branch the thread last recorded", async () => {
      // The thread was on #294's branch once; its checkout is on #42's now.
      const { dispatched, setScript, sweep } = await createHarness({
        threads: [{ ...holding(), branch: "fix-lint" }],
        script: elsewhere({ checks: [PASSING_CHECK] }),
      });
      await sweep();
      setScript(elsewhere({ checks: [FAILING_CHECK] }));
      expect(await sweep()).toBe(1);
      expect(dispatched[0]?.message.text).toContain(`is checked out at \`${LINT_FOLDER}\``);
    });

    it("finds one from a fork under the name it is checked out on here", async () => {
      const { dispatched, setScript, sweep } = await createHarness({
        threads: [holding()],
        script: elsewhere({ checks: [PASSING_CHECK], localBranch: "threadlines/pr-294/fix-lint" }),
      });
      await sweep();
      setScript(elsewhere({ checks: [FAILING_CHECK], localBranch: "threadlines/pr-294/fix-lint" }));
      expect(await sweep()).toBe(1);
      expect(dispatched[0]?.message.text).toContain(`is checked out at \`${LINT_FOLDER}\``);
    });

    it("turns off a fixing switch that has run out of turns once its pull request merges", async () => {
      const remarks = (count: number) =>
        activity(
          Array.from({ length: count }, (_unused, index) =>
            reviewerComment(`c${index + 1}`, `Remark ${index + 1}`),
          ),
        );
      const { commands, dispatched, setScript, setThreads, sweep } = await createHarness({
        threads: [holding()],
        script: elsewhere({ checks: [PASSING_CHECK] }),
      });
      await sweep();
      for (let count = 1; count <= 4; count += 1) {
        setScript({ ...elsewhere({ checks: [PASSING_CHECK] }), activity: remarks(count) });
        await sweep();
      }
      expect(dispatched).toHaveLength(3);
      expect(commands).toEqual([]);

      // Out of turns it rests like a thread with nothing to do; it is touched
      // here so the next sweep is the look after that rest.
      setThreads([{ ...holding(), updatedAt: "2026-05-04T11:00:00.000Z" }]);
      setScript({
        ...elsewhere({ checks: [PASSING_CHECK] }),
        detail: { ...mergeable([PASSING_CHECK]), state: "merged" },
      });
      await sweep();
      expect(commands).toEqual([
        expect.objectContaining({ pullRequestNumber: 294, autoFix: false }),
      ]);
    });

    it("turns off every switch held for one once it merges some other way", async () => {
      const merged = { ...mergeable([PASSING_CHECK]), state: "merged" as const };
      const { commands, sweep } = await createHarness({
        threads: [holding({ autoMerge: "squash" })],
        script: { ...elsewhere({ checks: [PASSING_CHECK] }), detail: merged },
      });

      await sweep();
      expect(commands).toEqual([
        expect.objectContaining({
          type: "thread.pull-request-automation.set",
          pullRequestNumber: 294,
          autoFix: false,
          autoMerge: null,
        }),
      ]);
    });

    it("waits for the commits its folder has not pushed before merging it", async () => {
      const { actions, setScript, sweep } = await createHarness({
        threads: [holding({ autoFix: false, autoMerge: "squash" })],
        script: elsewhere({ checks: [PASSING_CHECK], aheadCount: 1 }),
      });

      await sweep();
      expect(actions).toEqual([]);

      // Nor while the folders cannot be listed: the commits may still be there.
      setScript(elsewhere({ checks: [PASSING_CHECK], listFailed: true }));
      await sweep();
      expect(actions).toEqual([]);

      setScript(elsewhere({ checks: [PASSING_CHECK] }));
      await sweep();
      expect(actions).toEqual([
        {
          projectId: PROJECT_ID,
          host: "github.com",
          repository: REPOSITORY,
          number: 294,
          action: "merge",
          mergeMethod: "squash",
        },
      ]);
    });

    it("does not send the agent into a folder another thread is working in until it is done", async () => {
      // Its agent has moved into a folder inside that checkout.
      const busy = threadIn("other", {
        pullRequestAutoFix: false,
        latestTurn: RUNNING_TURN,
        effectiveCwd: `${LINT_FOLDER}/src`,
      });
      const { dispatched, setScript, setThreads, sweep } = await createHarness({
        threads: [holding(), busy],
        script: elsewhere({ checks: [PASSING_CHECK] }),
      });
      await sweep();
      setScript(elsewhere({ checks: [FAILING_CHECK] }));
      expect(await sweep()).toBe(0);

      setThreads([
        holding(),
        { ...busy, latestTurn: { ...RUNNING_TURN, state: "completed", completedAt: NOW_ISO } },
      ]);
      expect(await sweep()).toBe(1);
      expect(dispatched[0]?.message.text).toContain(LINT_FOLDER);
    });

    it("takes both switches together for the one on the checkout's branch, and looks at it once", async () => {
      // The thread's own switch asks for the merge, and the one it holds the
      // pull request by is fixing it, so a failing check is one to wait out.
      const { actions, commands, setScript, statusReads, sweep } = await createHarness({
        threads: [
          thread({
            pullRequestAutoFix: false,
            pullRequestAutoMerge: "squash",
            linkedPullRequests: [
              {
                number: PR_NUMBER,
                url: OPEN_PULL_REQUEST.pr!.url,
                autoFix: true,
                autoMerge: null,
              },
            ],
          }),
        ],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: mergeable([FAILING_CHECK]),
          activity: activity(),
        },
      });

      await sweep();
      expect(actions).toEqual([]);
      expect(commands).toEqual([]);
      expect(statusReads).toEqual(["/repos/widgets"]);

      // Fixed: the thread's own switch merges it, and goes off.
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: mergeable([PASSING_CHECK]),
        activity: activity(),
        merge: () => Effect.succeed({ state: "merged" }),
      });
      await sweep();
      expect(actions).toMatchObject([{ number: PR_NUMBER, action: "merge" }]);
      expect(commands[0]).toMatchObject({
        type: "thread.pull-request-automation.set",
        autoMerge: null,
      });
      expect(commands[0]).not.toHaveProperty("pullRequestNumber");
    });
  });

  describe("merge when checks pass", () => {
    const armed = thread({ pullRequestAutoFix: false, pullRequestAutoMerge: "rebase" });

    describe("a thread that moves to another computer (fleet.md, Part 3e)", () => {
      const moving = {
        transferId: ThreadMoveId.make("transfer-1"),
        target: { environmentId: EnvironmentId.make("environment-mac-mini"), label: "Mac mini" },
        agent: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" },
        phase: "exporting" as const,
        cancelRequested: false,
        startedAt: NOW_ISO,
      };
      const waiting = {
        requestId: ThreadMoveRequestId.make("request-1"),
        target: moving.target,
        mode: "when-done" as const,
        stage: "waiting" as const,
        requestedAt: NOW_ISO,
        requestedBy: { kind: "user" as const },
      };

      it("is never looked at, nor merged, while it waits to move, moves, or once it moved", async () => {
        for (const state of [
          { pendingMove: waiting },
          { move: moving },
          {
            move: { ...moving, movedAway: { threadId: ThreadId.make("there"), movedAt: NOW_ISO } },
          },
        ]) {
          const { actions, commands, statusReads, sweep } = await createHarness({
            threads: [{ ...armed, ...state }],
            script: {
              remote: OPEN_PULL_REQUEST,
              detail: mergeable([PASSING_CHECK]),
              activity: activity(),
              merge: () => Effect.succeed({ state: "merged" }),
            },
          });
          await sweep();
          // No look at all: no read of its checkout, so no baseline step either.
          expect(statusReads).toEqual([]);
          expect(actions).toEqual([]);
          expect(commands).toEqual([]);
        }
      });

      it("does not merge once the thread froze for its move while the host was being read", async () => {
        const gate = makeThreadActionGate();
        let freeze = () => {};
        const order: string[] = [];
        const { actions, setThreads, sweep } = await createHarness({
          threads: [armed],
          gate,
          script: {
            remote: OPEN_PULL_REQUEST,
            get detail() {
              freeze();
              return mergeable([PASSING_CHECK]);
            },
            activity: activity(),
            merge: () => Effect.succeed({ state: "merged" }),
          },
        });
        // The move takes the gate around its freeze, just as the watcher
        // decides to merge: the watcher waits for it, then reads the thread
        // as moving and stands down.
        let frozen: Promise<void> = Promise.resolve();
        freeze = () => {
          freeze = () => {};
          frozen = Effect.runPromise(
            gate.withThread(
              THREAD_ID,
              Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50))).pipe(
                Effect.andThen(
                  Effect.sync(() => {
                    setThreads([{ ...armed, move: moving }]);
                    order.push("frozen");
                  }),
                ),
              ),
            ),
          );
        };
        await sweep();
        await frozen;
        expect(order).toEqual(["frozen"]);
        expect(actions).toEqual([]);
      });

      it("a merge already under way finishes before the freeze, which waits for it", async () => {
        const gate = makeThreadActionGate();
        const order: string[] = [];
        let letMergeFinish = () => {};
        const mergeHeld = new Promise<void>((resolve) => {
          letMergeFinish = resolve;
        });
        let mergeStarted = () => {};
        const started = new Promise<void>((resolve) => {
          mergeStarted = resolve;
        });
        const { actions, sweep } = await createHarness({
          threads: [armed],
          gate,
          script: {
            remote: OPEN_PULL_REQUEST,
            detail: mergeable([PASSING_CHECK]),
            activity: activity(),
            merge: () =>
              Effect.promise(async () => {
                mergeStarted();
                await mergeHeld;
                order.push("merged");
                return { state: "merged" as const };
              }),
          },
        });
        const sweeping = sweep();
        await started;
        const freezing = Effect.runPromise(
          gate.withThread(
            THREAD_ID,
            Effect.sync(() => order.push("frozen")),
          ),
        );
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(order).toEqual([]);
        letMergeFinish();
        await Promise.all([sweeping, freezing]);
        expect(order).toEqual(["merged", "frozen"]);
        expect(actions.map((action) => action.action)).toEqual(["merge"]);
      });
    });

    it("waits for checks and pushes, then merges once and turns itself off", async () => {
      const { actions, commands, setScript, sweep } = await createHarness({
        threads: [armed],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: mergeable([PENDING_CHECK]),
          activity: activity(),
        },
      });

      await sweep();
      // Passing, but the thread still has a commit the host has not seen.
      setScript({
        remote: { ...OPEN_PULL_REQUEST, aheadCount: 1 },
        detail: mergeable([PASSING_CHECK]),
        activity: activity(),
      });
      await sweep();
      expect(actions).toEqual([]);

      // Pushed, but the host still answers for the commit before it.
      setScript({
        remote: { ...OPEN_PULL_REQUEST, upstreamHeadSha: "pushed" },
        detail: { ...mergeable([PASSING_CHECK]), headSha: "before" },
        activity: activity(),
      });
      await sweep();
      expect(actions).toEqual([]);

      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: mergeable([PASSING_CHECK]),
        activity: activity(),
        merge: () => Effect.succeed({ state: "merged" }),
      });
      await sweep();

      // The repository no longer allows the chosen method, so its own first choice runs.
      expect(actions).toEqual([
        {
          projectId: PROJECT_ID,
          host: "github.com",
          repository: REPOSITORY,
          number: PR_NUMBER,
          action: "merge",
          mergeMethod: "squash",
        },
      ]);
      expect(commands.map((command) => command.type)).toEqual([
        "thread.pull-request-automation.set",
        "thread.activity.append",
      ]);
      expect(commands[0]).toMatchObject({ threadId: THREAD_ID, autoMerge: null });
      expect(commands[1]).toMatchObject({
        activity: { tone: "info", kind: "pull-request.auto-merge.merged" },
      });
    });

    it("gives up on a failing check unless the thread is fixing it", async () => {
      const failing = mergeable([FAILING_CHECK]);
      const fixing = await createHarness({
        threads: [{ ...armed, pullRequestAutoFix: true }],
        script: { remote: OPEN_PULL_REQUEST, detail: failing, activity: activity() },
      });
      await fixing.sweep();
      expect(fixing.commands).toEqual([]);
      await runtime?.dispose();

      const { actions, commands, sweep } = await createHarness({
        threads: [armed],
        script: { remote: OPEN_PULL_REQUEST, detail: failing, activity: activity() },
      });
      await sweep();
      expect(actions).toEqual([]);
      expect(commands[0]).toMatchObject({ autoMerge: null });
      expect(commands[1]).toMatchObject({
        activity: {
          tone: "warning",
          kind: "pull-request.auto-merge.stopped",
          payload: { detail: "A check failed" },
        },
      });
    });

    it("reports a merge the host refused, and does not retry it", async () => {
      const { actions, commands, sweep } = await createHarness({
        threads: [armed],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
          merge: () =>
            Effect.fail(
              new PullRequestServiceError({
                operation: "runAction",
                detail: "Base branch was modified",
              }),
            ),
        },
      });

      await sweep();
      expect(actions).toHaveLength(1);
      expect(commands[0]).toMatchObject({ autoMerge: null });
      expect(commands[1]).toMatchObject({
        activity: {
          tone: "error",
          kind: "pull-request.auto-merge.failed",
          payload: { detail: "Base branch was modified" },
        },
      });
    });

    it("turns itself off quietly when the pull request closes some other way", async () => {
      const { actions, commands, sweep } = await createHarness({
        threads: [armed],
        script: {
          remote: { ...OPEN_PULL_REQUEST, pr: { ...OPEN_PULL_REQUEST.pr!, state: "merged" } },
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
        },
      });

      await sweep();
      expect(actions).toEqual([]);
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({
        type: "thread.pull-request-automation.set",
        autoMerge: null,
      });
    });

    it("leaves alone a pull request the checkout found in another repository", async () => {
      // The agent ended its turn in another repository's folder, whose branch
      // has a pull request of its own under the same number.
      const { actions, commands, setScript, setThreads, statusReads, sweep } = await createHarness({
        threads: [armed],
        script: {
          remote: {
            ...OPEN_PULL_REQUEST,
            pr: {
              ...OPEN_PULL_REQUEST.pr!,
              url: `https://github.com/acme/gadgets/pull/${PR_NUMBER}`,
            },
          },
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });

      expect(await sweep()).toBe(0);
      expect(actions).toEqual([]);
      expect(commands).toEqual([]);

      // Nor does that pull request closing end the wait for the project's own.
      // The thread has been touched since, so it is looked at again.
      setThreads([{ ...armed, updatedAt: "2026-05-04T11:00:00.000Z" }]);
      setScript({
        remote: {
          ...OPEN_PULL_REQUEST,
          pr: {
            ...OPEN_PULL_REQUEST.pr!,
            url: `https://github.com/acme/gadgets/pull/${PR_NUMBER}`,
            state: "closed",
          },
        },
        detail: mergeable([PASSING_CHECK]),
        activity: activity(),
      });
      await sweep();
      expect(statusReads).toHaveLength(2);
      expect(commands).toEqual([]);
    });

    it("does not merge once the switch went off while the host was being read", async () => {
      let untick = () => {};
      const { actions, commands, setThreads, sweep } = await createHarness({
        threads: [armed],
        script: {
          remote: OPEN_PULL_REQUEST,
          // The user takes the switch back while the watcher reads the host.
          get detail() {
            untick();
            return mergeable([PASSING_CHECK]);
          },
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });
      untick = () => setThreads([{ ...armed, pullRequestAutoMerge: null }]);

      await sweep();
      expect(actions).toEqual([]);
      expect(commands).toEqual([]);
    });

    it("merges a linked pull request by its own switch, and turns only that one off", async () => {
      // A checkout on #294's branch reads #294.
      const onLinkedBranch: VcsStatusRemoteResult = {
        ...OPEN_PULL_REQUEST,
        pr: {
          ...OPEN_PULL_REQUEST.pr!,
          number: 294,
          url: `https://github.com/${REPOSITORY}/pull/294`,
        },
      };
      const { actions, commands, setScript, sweep } = await createHarness({
        // Nothing armed for the thread's own branch; one linked pull request is.
        threads: [
          thread({
            pullRequestAutoFix: false,
            linkedPullRequests: [
              {
                number: 294,
                url: `https://github.com/${REPOSITORY}/pull/294`,
                autoFix: false,
                autoMerge: "squash",
              },
            ],
            participants: [],
          }),
        ],
        // The thread has since moved onto the linked pull request's branch,
        // and its checkout holds a commit the host has not seen.
        script: {
          remote: { ...onLinkedBranch, aheadCount: 1 },
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
        },
      });

      await sweep();
      expect(actions).toEqual([]);

      setScript({
        remote: onLinkedBranch,
        detail: mergeable([PASSING_CHECK]),
        activity: activity(),
        merge: () => Effect.succeed({ state: "merged" }),
        // Renamed on the host since it was linked: the same pull request, at a new address.
        renamedTo: "acme/widgets-two",
      });
      await sweep();
      expect(actions).toEqual([
        {
          projectId: PROJECT_ID,
          host: "github.com",
          repository: REPOSITORY,
          number: 294,
          action: "merge",
          mergeMethod: "squash",
        },
      ]);
      expect(commands[0]).toMatchObject({
        type: "thread.pull-request-automation.set",
        pullRequestNumber: 294,
        autoMerge: null,
      });
      expect(commands[1]).toMatchObject({
        activity: {
          kind: "pull-request.auto-merge.merged",
          summary: "Merged #294 after its checks passed",
        },
      });
    });

    it("does not merge a linked pull request once the project points at another repository", async () => {
      const gadgets = project();
      const { actions, commands, sweep } = await createHarness({
        threads: [
          thread({
            pullRequestAutoFix: false,
            linkedPullRequests: [
              {
                number: 294,
                url: `https://github.com/${REPOSITORY}/pull/294`,
                autoFix: false,
                autoMerge: "squash",
              },
            ],
          }),
        ],
        // The other repository has a pull request of its own under that number.
        projects: [
          {
            ...gadgets,
            repositoryIdentity: {
              ...gadgets.repositoryIdentity!,
              displayName: "acme/gadgets",
              name: "gadgets",
            },
          },
        ],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });

      await sweep();
      expect(actions).toEqual([]);
      expect(commands).toEqual([]);
    });

    it("counts the checkout's unpushed commits for a linked pull request it is on, whatever the thread's branch is called", async () => {
      const { actions, setScript, sweep } = await createHarness({
        threads: [
          thread({
            pullRequestAutoFix: false,
            // The agent checked the linked pull request's branch out, and the
            // thread has not caught up with the name yet.
            branch: "the-branch-before",
            linkedPullRequests: [
              {
                number: PR_NUMBER,
                url: `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`,
                autoFix: false,
                autoMerge: "squash",
              },
            ],
          }),
        ],
        script: {
          remote: { ...OPEN_PULL_REQUEST, aheadCount: 1 },
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });

      await sweep();
      expect(actions).toEqual([]);

      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: mergeable([PASSING_CHECK]),
        activity: activity(),
        merge: () => Effect.succeed({ state: "merged" }),
      });
      await sweep();
      expect(actions).toHaveLength(1);
    });

    it("counts a place in the merge queue as handed over, not as a failed merge", async () => {
      // A base with a merge queue answers the merge by queueing the pull request.
      const waiting = {
        ...mergeable([PASSING_CHECK]),
        mergeGate: "behind" as const,
        baseComparison: "behind" as const,
        requiresUpToDateBranch: true,
        mergeQueue: { position: null },
      };
      const { actions, commands, sweep } = await createHarness({
        threads: [armed],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: waiting,
          detailAfterMerge: { ...waiting, mergeQueue: { position: 1 } },
          activity: activity(),
          merge: () => Effect.succeed({ state: "open" }),
        },
      });

      await sweep();
      expect(actions).toHaveLength(1);
      expect(commands[0]).toMatchObject({ autoMerge: null });
      expect(commands[1]).toMatchObject({
        activity: { tone: "info", kind: "pull-request.auto-merge.queued" },
      });
    });

    it("merges as the turn ends though the agent waits in the background, which may be for this merge", async () => {
      // Both switches on for the pull request it holds by number, ticked mid-turn.
      const holding = thread({
        pullRequestAutoFix: false,
        linkedPullRequests: [
          {
            number: PR_NUMBER,
            url: `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`,
            autoFix: true,
            autoMerge: "squash",
          },
        ],
      });
      const { actions, dispatched, emit, setThreads, snapshotReads, start } = await createHarness({
        threads: [{ ...holding, latestTurn: RUNNING_TURN }],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });
      const stop = await start();
      try {
        // Starting sweeps once and passes over the thread mid-turn.
        await vi.waitFor(() => expect(snapshotReads()).toBe(1));
        emit(turnEvent("thread.turn-start-requested"));
        // The agent ends its turn on a loop that waits for the pull request to merge.
        setThreads([{ ...holding, session: AWAITING_BACKGROUND }]);
        emit(turnEvent("thread.session-set", AWAITING_BACKGROUND));
        await vi.waitFor(() => expect(actions).toHaveLength(1));
        expect(actions[0]).toMatchObject({ number: PR_NUMBER, action: "merge" });
        expect(dispatched).toEqual([]);
      } finally {
        await stop();
      }
    });

    it("merges as soon as the switch comes on, not at the next interval", async () => {
      const { actions, emit, setThreads, snapshotReads, start } = await createHarness({
        threads: [{ ...armed, pullRequestAutoMerge: null }],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: mergeable([PASSING_CHECK]),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });
      const stop = await start();
      try {
        // Starting sweeps once and finds nothing armed; the next sweep is a minute away.
        await vi.waitFor(() => expect(snapshotReads()).toBe(1));
        setThreads([armed]);
        emit(switchedOn({ autoMerge: "rebase" }));
        await vi.waitFor(() => expect(actions).toHaveLength(1));
      } finally {
        await stop();
      }
    });
  });

  describe("server auto-fix defaults", () => {
    it("respects pullRequestAutoFixMaxRounds when capping fix rounds", async () => {
      const { dispatched, setScript, sweep } = await createHarness({
        threads: [thread()],
        settings: { pullRequestAutoFixMaxRounds: 1 },
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: detail([]),
          activity: activity(),
        },
      });

      await sweep();
      for (let index = 1; index <= 3; index += 1) {
        setScript({
          remote: OPEN_PULL_REQUEST,
          detail: detail([]),
          activity: activity(
            Array.from({ length: index }, (_unused, position) =>
              reviewerComment(`c${position + 1}`, `Remark ${position + 1}`),
            ),
          ),
        });
        await sweep();
      }
      expect(dispatched).toHaveLength(1);
    });

    it("ignores reviewer comments in checks mode and advances comment watermarks while deferred", async () => {
      const { dispatched, setScript, setThreads, sweep } = await createHarness({
        threads: [thread()],
        settings: { pullRequestAutoFixDefault: "checks" },
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: detail([PASSING_CHECK]),
          activity: activity(),
        },
      });

      // Baseline sweep
      await sweep();

      // Reviewer comment arrives while a turn is running (deferred path) — must NOT trigger
      setThreads([thread({ latestTurn: RUNNING_TURN })]);
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity([reviewerComment("c-ignored", "Please rename this helper")]),
      });
      await sweep();
      expect(dispatched).toEqual([]);

      // Turn finishes, same comment is still present — still ignored in checks mode
      setThreads([thread()]);
      await sweep();
      expect(dispatched).toEqual([]);

      // A failing check DOES trigger in checks mode, without replaying the comment
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([FAILING_CHECK]),
        activity: activity([reviewerComment("c-ignored", "Please rename this helper")]),
      });
      await sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.message.text).toContain("typecheck");
      expect(dispatched[0]?.message.text).not.toContain("Please rename this helper");
    });

    it("does not match a linked pull request from github.com when the project belongs to a GHES host", async () => {
      const ghesProject = project({
        repositoryIdentity: {
          canonicalKey: "github.acme.internal/acme/widgets",
          host: "github.acme.internal",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://github.acme.internal/acme/widgets.git",
          },
          displayName: REPOSITORY,
          provider: "github",
          owner: "acme",
          name: "widgets",
        },
      });
      const linkedThread = thread({
        pullRequestAutoFix: false,
        pullRequestAutoMerge: null,
        linkedPullRequests: [
          {
            number: PR_NUMBER,
            url: `https://github.com/${REPOSITORY}/pull/${PR_NUMBER}`,
            autoFix: true,
            autoMerge: "squash",
          },
        ],
      });
      const { actions, dispatched, sweep } = await createHarness({
        projects: [ghesProject],
        threads: [linkedThread],
        script: {
          remote: null,
          detail: mergeable([PASSING_CHECK]),
          activity: activity([reviewerComment("c-cross-host", "Please fix this")]),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });

      await sweep();
      expect(actions).toEqual([]);
      expect(dispatched).toEqual([]);
    });

    it("watches GitLab merge requests, resets carried failures on new headSha, and sends expectedHeadSha on auto-merge", async () => {
      const gitlabRepo = "acme/platform/widgets";
      const gitlabProject = project({
        repositoryIdentity: {
          canonicalKey: `gitlab.acme.internal/${gitlabRepo}`,
          host: "gitlab.acme.internal",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://gitlab.acme.internal/${gitlabRepo}.git`,
          },
          displayName: gitlabRepo,
          provider: "gitlab",
          owner: "acme/platform",
          name: "widgets",
        },
      });
      const gitlabUrl = `https://gitlab.acme.internal/${gitlabRepo}/-/merge_requests/${PR_NUMBER}`;
      const gitlabRemote: VcsStatusRemoteResult = {
        ...OPEN_PULL_REQUEST,
        pr: {
          ...OPEN_PULL_REQUEST.pr!,
          url: gitlabUrl,
        },
      };
      const gitlabDetail = (
        checks: readonly PullRequestCheck[],
        overrides: Partial<PullRequestDetail> = {},
      ): PullRequestDetail => ({
        ...detail(checks),
        provider: "gitlab",
        host: "gitlab.acme.internal",
        repository: gitlabRepo,
        url: gitlabUrl,
        headSha: "sha-commit-1",
        mergeGate: "clear",
        capabilities: {
          ...detail(checks).capabilities,
          actions: ["merge", "enable-auto-merge", "disable-auto-merge"],
        },
        ...overrides,
      });

      const { actions, dispatched, setScript, sweep } = await createHarness({
        projects: [gitlabProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: gitlabRemote,
          detail: gitlabDetail([FAILING_CHECK], { headSha: "sha-commit-1" }),
          activity: activity(),
        },
      });

      // Baseline sweep observes failing check on sha-commit-1.
      await sweep();
      expect(dispatched).toEqual([]);

      // New commit pushed (sha-commit-2) fails the SAME job name quickly without an intermediate passing poll.
      setScript({
        remote: gitlabRemote,
        detail: gitlabDetail([FAILING_CHECK], { headSha: "sha-commit-2" }),
        activity: activity(),
      });
      await sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.message.text).toContain(`Merge request !${PR_NUMBER} on ${gitlabRepo}`);
      expect(dispatched[0]?.message.text).toContain("typecheck");

      // Now test SHA-guarded GitLab auto-merge on a settled passing MR.
      const settled = "2026-05-04T09:50:00.000Z";
      const mergeHarness = await createHarness({
        projects: [gitlabProject],
        threads: [thread({ pullRequestAutoFix: false, pullRequestAutoMerge: "squash" })],
        script: {
          remote: gitlabRemote,
          detail: gitlabDetail([PASSING_CHECK], {
            headSha: "sha-commit-3",
            updatedAt: settled,
            mergeGate: "clear",
          }),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });
      await mergeHarness.sweep();
      expect(mergeHarness.actions).toEqual([
        expect.objectContaining({
          host: "gitlab.acme.internal",
          repository: gitlabRepo,
          number: PR_NUMBER,
          action: "merge",
          mergeMethod: "squash",
          expectedHeadSha: "sha-commit-3",
        }),
      ]);
      expect(actions).toEqual([]);
    });

    it("preserves armed auto-merge when GitLab rejects merge with 409 SHA mismatch", async () => {
      const gitlabRepo = "acme/platform/widgets";
      const gitlabProject = project({
        repositoryIdentity: {
          canonicalKey: `gitlab.com/${gitlabRepo}`,
          host: "gitlab.com",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://gitlab.com/${gitlabRepo}.git`,
          },
          displayName: gitlabRepo,
          provider: "gitlab",
          owner: "acme/platform",
          name: "widgets",
        },
      });
      const gitlabUrl = `https://gitlab.com/${gitlabRepo}/-/merge_requests/${PR_NUMBER}`;
      const gitlabRemote: VcsStatusRemoteResult = {
        ...OPEN_PULL_REQUEST,
        pr: {
          ...OPEN_PULL_REQUEST.pr!,
          url: gitlabUrl,
        },
      };
      const baseDetail: PullRequestDetail = {
        ...detail([PASSING_CHECK]),
        provider: "gitlab",
        host: "gitlab.com",
        repository: gitlabRepo,
        url: gitlabUrl,
        headSha: "sha-before-push",
        updatedAt: "2026-05-04T09:50:00.000Z",
        mergeGate: "clear",
        capabilities: {
          ...detail([PASSING_CHECK]).capabilities,
          actions: ["merge"],
        },
      };
      const { actions, commands, sweep } = await createHarness({
        projects: [gitlabProject],
        threads: [thread({ pullRequestAutoFix: false, pullRequestAutoMerge: "squash" })],
        script: {
          remote: gitlabRemote,
          detail: baseDetail,
          detailAfterMerge: { ...baseDetail, headSha: "sha-after-push" },
          activity: activity(),
          merge: () =>
            Effect.fail(
              new PullRequestServiceError({
                operation: "runAction",
                detail: "HTTP 409: SHA does not match HEAD of source branch",
              }),
            ),
        },
      });

      await sweep();
      expect(actions).toHaveLength(1);
      expect(actions[0]?.expectedHeadSha).toBe("sha-before-push");
      // Must NOT disarm auto-merge or emit a merge-failed error activity on head race.
      expect(commands.filter((c) => c.type === "thread.pull-request-automation.set")).toEqual([]);
      expect(commands.filter((c) => c.type === "thread.activity.append")).toEqual([]);

      // Also keeps auto-merge armed when the follow-up detail read after a 409 SHA mismatch fails.
      const timeoutHarness = await createHarness({
        projects: [gitlabProject],
        threads: [thread({ pullRequestAutoFix: false, pullRequestAutoMerge: "squash" })],
        script: {
          remote: gitlabRemote,
          detail: baseDetail,
          detailAfterMerge: "fail",
          activity: activity(),
          merge: () =>
            Effect.fail(
              new PullRequestServiceError({
                operation: "runAction",
                detail: "HTTP 409: SHA does not match HEAD of source branch",
              }),
            ),
        },
      });
      await timeoutHarness.sweep();
      expect(
        timeoutHarness.commands.filter((c) => c.type === "thread.pull-request-automation.set"),
      ).toEqual([]);
      expect(timeoutHarness.commands.filter((c) => c.type === "thread.activity.append")).toEqual(
        [],
      );
    });

    it("preserves prior headSha across an intervening read without headSha so a new commit's repeat failure still triggers auto-fix", async () => {
      const { dispatched, setScript, sweep } = await createHarness({
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: { ...detail([FAILING_CHECK]), headSha: "sha-commit-a" },
          activity: activity(),
        },
      });

      // Baseline observes failure on commit A.
      await sweep();
      expect(dispatched).toEqual([]);

      // Intervening read omits headSha.
      const { headSha: _omitted, ...detailWithoutHeadSha } = detail([FAILING_CHECK]);
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detailWithoutHeadSha,
        activity: activity(),
      });
      await sweep();
      expect(dispatched).toEqual([]);

      // Commit B fails the same check name: must detect headSha change from A -> B.
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: { ...detail([FAILING_CHECK]), headSha: "sha-commit-b" },
        activity: activity(),
      });
      await sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.message.text).toContain("typecheck");
    });

    it("honors per-project pullRequestAutoFixDefault and pullRequestAutoFixMaxRounds overrides", async () => {
      // Computer default is `checks` only and maxRounds = 5, while this project overrides to
      // `checks_and_comments` with maxRounds = 1.
      const { dispatched, setScript, sweep } = await createHarness({
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        settings: {
          pullRequestAutoFixDefault: "checks",
          pullRequestAutoFixMaxRounds: 5,
          sourceControlProjectOverrides: {
            [PROJECT_ID]: {
              pullRequestAutoFixDefault: "checks_and_comments",
              pullRequestAutoFixMaxRounds: 1,
            },
          },
        },
        script: {
          remote: OPEN_PULL_REQUEST,
          detail: detail([PASSING_CHECK]),
          activity: activity(),
        },
      });

      // Baseline sweep records clean state.
      await sweep();
      expect(dispatched).toEqual([]);

      // New reviewer comment triggers round 1 because project overrode default to checks_and_comments.
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity([reviewerComment("c1", "Please rename this helper")]),
      });
      await sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.message.text).toContain("Please rename this helper");

      // A second reviewer comment is blocked by the project's maxRounds = 1 cap.
      setScript({
        remote: OPEN_PULL_REQUEST,
        detail: detail([PASSING_CHECK]),
        activity: activity([
          reviewerComment("c1", "Please rename this helper"),
          reviewerComment("c2", "Also add a unit test"),
        ]),
      });
      await sweep();
      expect(dispatched).toHaveLength(1);
    });

    it("watches Bitbucket Cloud PRs, matches 12-char short headSha, ignores empty vote rows, and skips comments when viewer is unknown", async () => {
      const bitbucketRepo = "acme/widgets";
      const bitbucketProject = project({
        repositoryIdentity: {
          canonicalKey: `bitbucket.org/${bitbucketRepo}`,
          host: "bitbucket.org",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://bitbucket.org/${bitbucketRepo}.git`,
          },
          displayName: bitbucketRepo,
          provider: "bitbucket",
          owner: "acme",
          name: "widgets",
        },
      });
      const bitbucketUrl = `https://bitbucket.org/${bitbucketRepo}/pull-requests/${PR_NUMBER}`;
      const fullSha = "9e0b7a1f3c4d5e6f708192a3b4c5d6e7f8091a2b";
      const bitbucketRemote: VcsStatusRemoteResult = {
        ...OPEN_PULL_REQUEST,
        upstreamHeadSha: fullSha,
        pr: {
          ...OPEN_PULL_REQUEST.pr!,
          url: bitbucketUrl,
        },
      };
      const bitbucketDetail = (
        checks: readonly PullRequestCheck[],
        overrides: Partial<PullRequestDetail> = {},
      ): PullRequestDetail => {
        const { mergeGate: _mergeGate, ...base } = detail(checks);
        return {
          ...base,
          provider: "bitbucket",
          host: "bitbucket.org",
          repository: bitbucketRepo,
          url: bitbucketUrl,
          headSha: "9e0b7a1f3c4d",
          capabilities: {
            ...base.capabilities,
            actions: ["merge", "close"],
          },
          ...overrides,
        };
      };

      const { dispatched, setScript, sweep } = await createHarness({
        projects: [bitbucketProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: bitbucketRemote,
          detail: bitbucketDetail([PASSING_CHECK]),
          activity: activity(),
        },
      });

      // Baseline sweep records passing state; 12-char headSha matches 40-char upstreamHeadSha.
      await sweep();
      expect(dispatched).toEqual([]);

      // Empty-body approval vote entry from Bitbucket must NOT trigger a turn.
      setScript({
        remote: bitbucketRemote,
        detail: bitbucketDetail([PASSING_CHECK]),
        activity: activity([reviewerComment("vote:alice", "")]),
      });
      await sweep();
      expect(dispatched).toEqual([]);

      // Real failing check and reviewer comment trigger auto-fix when viewer is known.
      setScript({
        remote: bitbucketRemote,
        detail: bitbucketDetail([FAILING_CHECK]),
        activity: activity([
          reviewerComment("vote:alice", ""),
          reviewerComment("c-bb-1", "Please tighten the null check"),
        ]),
      });
      await sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.message.text).toContain("typecheck");
      expect(dispatched[0]?.message.text).toContain("Please tighten the null check");

      // Scoped Bitbucket access token (viewer unknown: viewerIsAuthor=false, canReview=false):
      // skips comment auto-fix so it never self-replies, while still auto-fixing failing checks.
      const scopedHarness = await createHarness({
        projects: [bitbucketProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: bitbucketRemote,
          detail: bitbucketDetail([PASSING_CHECK], {
            viewerIsAuthor: false,
            viewer: {
              canWrite: false,
              writeAccess: "unknown",
              canReview: false,
              canManage: false,
            },
          }),
          activity: activity(),
        },
      });
      await scopedHarness.sweep();
      expect(scopedHarness.dispatched).toEqual([]);

      scopedHarness.setScript({
        remote: bitbucketRemote,
        detail: bitbucketDetail([PASSING_CHECK], {
          viewerIsAuthor: false,
          viewer: {
            canWrite: false,
            writeAccess: "unknown",
            canReview: false,
            canManage: false,
          },
        }),
        activity: activity([reviewerComment("c-bb-unknown", "Could be viewer's own remark")]),
      });
      await scopedHarness.sweep();
      expect(scopedHarness.dispatched).toEqual([]);

      scopedHarness.setScript({
        remote: bitbucketRemote,
        detail: bitbucketDetail([FAILING_CHECK], {
          viewerIsAuthor: false,
          viewer: {
            canWrite: false,
            writeAccess: "unknown",
            canReview: false,
            canManage: false,
          },
        }),
        activity: activity([reviewerComment("c-bb-unknown", "Could be viewer's own remark")]),
      });
      await scopedHarness.sweep();
      expect(scopedHarness.dispatched).toHaveLength(1);
      expect(scopedHarness.dispatched[0]?.message.text).toContain("typecheck");
      expect(scopedHarness.dispatched[0]?.message.text).not.toContain("Could be viewer's own");

      // Armed auto-merge on Bitbucket disarms safely without ever calling merge.
      const mergeHarness = await createHarness({
        projects: [bitbucketProject],
        threads: [thread({ pullRequestAutoFix: false, pullRequestAutoMerge: "squash" })],
        script: {
          remote: bitbucketRemote,
          detail: bitbucketDetail([PASSING_CHECK], {
            updatedAt: "2026-05-04T09:50:00.000Z",
          }),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });
      await mergeHarness.sweep();
      expect(mergeHarness.actions).toEqual([]);
      expect(
        mergeHarness.commands.some(
          (command) => command.type === "thread.pull-request-automation.set",
        ),
      ).toBe(true);
    });

    it("watches Azure DevOps PRs, distinguishes duplicate check names by id, skips comments when viewer is unknown, and disarms server auto-merge", async () => {
      const azureRepo = "acme/Platform/tools";
      const azureProject = project({
        repositoryIdentity: {
          canonicalKey: "dev.azure.com/acme/platform/_git/tools",
          host: "dev.azure.com",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://dev.azure.com/acme/Platform/_git/tools",
          },
          displayName: "acme/Platform/_git/tools",
          provider: "azure-devops",
          owner: "acme/Platform",
          name: "tools",
        },
      });
      const azureUrl = `https://dev.azure.com/acme/Platform/_git/tools/pullrequest/${PR_NUMBER}`;
      // Use a legacy visualstudio.com remote PR URL to verify alias matching in isSamePullRequest.
      const azureRemote: VcsStatusRemoteResult = {
        ...OPEN_PULL_REQUEST,
        pr: {
          ...OPEN_PULL_REQUEST.pr!,
          url: `https://acme.visualstudio.com/Platform/_git/tools/pullrequest/${PR_NUMBER}`,
        },
      };
      const buildA: PullRequestCheck = {
        id: "policy:10",
        name: "Build",
        status: "failure",
        description: null,
        url: "https://dev.azure.com/acme/Platform/_build/results?buildId=100",
        required: true,
      };
      const buildBPassing: PullRequestCheck = {
        id: "policy:11",
        name: "Build",
        status: "success",
        description: null,
        url: "https://dev.azure.com/acme/Platform/_build/results?buildId=101",
        required: true,
      };
      const buildBFailing: PullRequestCheck = {
        ...buildBPassing,
        status: "failure",
      };
      const azureDetail = (
        checks: readonly PullRequestCheck[],
        overrides: Partial<PullRequestDetail> = {},
      ): PullRequestDetail => {
        const base = detail(checks);
        return {
          ...base,
          provider: "azure-devops",
          host: "dev.azure.com",
          repository: azureRepo,
          url: azureUrl,
          capabilities: {
            ...base.capabilities,
            actions: ["merge", "close", "enable-auto-merge", "disable-auto-merge"],
          },
          ...overrides,
        };
      };

      const { dispatched, setScript, sweep } = await createHarness({
        projects: [azureProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: azureRemote,
          detail: azureDetail([buildA, buildBPassing]),
          activity: activity(),
        },
      });

      // Baseline sweep observes policy:10 already failing and policy:11 passing.
      await sweep();
      expect(dispatched).toEqual([]);

      // policy:11 fails later with the exact same display name ("Build"): must still trigger a fix.
      setScript({
        remote: azureRemote,
        detail: azureDetail([buildA, buildBFailing]),
        activity: activity([reviewerComment("12:1", "Please add a policy test")]),
      });
      await sweep();
      expect(dispatched).toHaveLength(1);
      expect(dispatched[0]?.message.text).toContain("Build");
      expect(dispatched[0]?.message.text).toContain("Please add a policy test");

      // Unknown viewer (e.g., 403 on connectionData) skips comment auto-fix while still fixing failing checks.
      const unknownViewerHarness = await createHarness({
        projects: [azureProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: azureRemote,
          detail: azureDetail([buildBPassing], {
            viewerIsAuthor: false,
            viewer: {
              canWrite: false,
              writeAccess: "unknown",
              canReview: false,
              canManage: false,
            },
          }),
          activity: activity(),
        },
      });
      await unknownViewerHarness.sweep();
      expect(unknownViewerHarness.dispatched).toEqual([]);

      unknownViewerHarness.setScript({
        remote: azureRemote,
        detail: azureDetail([buildBFailing], {
          viewerIsAuthor: false,
          viewer: {
            canWrite: false,
            writeAccess: "unknown",
            canReview: false,
            canManage: false,
          },
        }),
        activity: activity([reviewerComment("20:1", "Could be viewer comment")]),
      });
      await unknownViewerHarness.sweep();
      expect(unknownViewerHarness.dispatched).toHaveLength(1);
      expect(unknownViewerHarness.dispatched[0]?.message.text).toContain("Build");
      expect(unknownViewerHarness.dispatched[0]?.message.text).not.toContain(
        "Could be viewer comment",
      );

      // Armed server-side auto-merge on Azure DevOps disarms safely without calling merge.
      const mergeHarness = await createHarness({
        projects: [azureProject],
        threads: [thread({ pullRequestAutoFix: false, pullRequestAutoMerge: "squash" })],
        script: {
          remote: azureRemote,
          detail: azureDetail([buildBPassing], {
            mergeGate: "clear",
            updatedAt: "2026-05-04T09:50:00.000Z",
          }),
          activity: activity(),
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });
      await mergeHarness.sweep();
      expect(mergeHarness.actions).toEqual([]);
      expect(
        mergeHarness.commands.some(
          (command) => command.type === "thread.pull-request-automation.set",
        ),
      ).toBe(true);

      // B2: even when cached detail says viewerIsAuthor=true, activity.viewerKnown=false
      // suppresses comment auto-fix so the watcher never replies to the viewer's own comment.
      const staleViewerHarness = await createHarness({
        projects: [azureProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: azureRemote,
          detail: azureDetail([buildBPassing], { viewerIsAuthor: true }),
          activity: { ...activity(), viewerKnown: false },
        },
      });
      await staleViewerHarness.sweep();
      staleViewerHarness.setScript({
        remote: azureRemote,
        detail: azureDetail([buildBPassing], { viewerIsAuthor: true }),
        activity: {
          ...activity([reviewerComment("30:1", "Viewer own comment mislabeled during 403")]),
          viewerKnown: false,
        },
      });
      await staleViewerHarness.sweep();
      expect(staleViewerHarness.dispatched).toEqual([]);

      // B3: in checks-only mode, a failing activity read does NOT block check auto-fix.
      const checksOnlyHarness = await createHarness({
        projects: [azureProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        settings: { pullRequestAutoFixDefault: "checks" },
        script: {
          remote: azureRemote,
          detail: azureDetail([buildBPassing]),
          activity: "fail",
        },
      });
      await checksOnlyHarness.sweep();
      expect(checksOnlyHarness.dispatched).toEqual([]);

      checksOnlyHarness.setScript({
        remote: azureRemote,
        detail: azureDetail([buildBFailing]),
        activity: "fail",
      });
      await checksOnlyHarness.sweep();
      expect(checksOnlyHarness.dispatched).toHaveLength(1);
      expect(checksOnlyHarness.dispatched[0]?.message.text).toContain("Build");
    });

    it("watches Gitea/Forgejo PRs on custom ports for check and comment auto-fix, disarms auto-merge, and matches /files URLs", async () => {
      const giteaProject = project({
        repositoryIdentity: {
          canonicalKey: "git.corp.internal:8443/team/app",
          host: "git.corp.internal:8443",
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: "https://git.corp.internal:8443/team/app.git",
          },
          displayName: "team/app",
          provider: "gitea",
          owner: "team",
          name: "app",
        },
      });
      const giteaUrl = `https://git.corp.internal:8443/team/app/pulls/${PR_NUMBER}`;
      const giteaRemote: VcsStatusRemoteResult = {
        ...OPEN_PULL_REQUEST,
        pr: {
          ...OPEN_PULL_REQUEST.pr!,
          url: `${giteaUrl}/files`,
        },
      };
      const passingCheck: PullRequestCheck = {
        id: "1",
        name: "ci/build",
        status: "success",
        description: "Passed",
        url: "https://ci.corp.internal/1",
      };
      const failingCheck: PullRequestCheck = {
        id: "2",
        name: "ci/build",
        status: "failure",
        description: "Failed",
        url: "https://ci.corp.internal/2",
      };
      const giteaDetail = (
        checks: readonly PullRequestCheck[],
        overrides: Partial<PullRequestDetail> = {},
      ): PullRequestDetail => {
        const base = detail(checks);
        return {
          ...base,
          provider: "gitea",
          host: "git.corp.internal:8443",
          repository: "team/app",
          url: giteaUrl,
          headSha: "gitea-sha-1",
          checksState: checks.some((entry) => entry.status === "failure") ? "failure" : "success",
          ...overrides,
        };
      };

      const harness = await createHarness({
        projects: [giteaProject],
        threads: [thread({ pullRequestAutoFix: true, pullRequestAutoMerge: null })],
        script: {
          remote: giteaRemote,
          detail: giteaDetail([passingCheck]),
          activity: { ...activity(), viewerKnown: true },
        },
      });
      await harness.sweep();
      expect(harness.dispatched).toEqual([]);

      harness.setScript({
        remote: giteaRemote,
        detail: giteaDetail([failingCheck]),
        activity: {
          ...activity([reviewerComment("401", "Please fix this edge case")]),
          viewerKnown: true,
        },
      });
      await harness.sweep();
      expect(harness.dispatched).toHaveLength(1);
      expect(harness.dispatched[0]?.message.text).toContain("ci/build");
      expect(harness.dispatched[0]?.message.text).toContain("Please fix this edge case");

      // Armed server-side auto-merge on Gitea disarms cleanly without calling merge.
      const mergeHarness = await createHarness({
        projects: [giteaProject],
        threads: [thread({ pullRequestAutoFix: false, pullRequestAutoMerge: "squash" })],
        script: {
          remote: giteaRemote,
          detail: giteaDetail([passingCheck], {
            mergeGate: "clear",
            updatedAt: "2026-05-04T09:50:00.000Z",
          }),
          activity: { ...activity(), viewerKnown: true },
          merge: () => Effect.succeed({ state: "merged" }),
        },
      });
      await mergeHarness.sweep();
      expect(mergeHarness.actions).toEqual([]);
      expect(
        mergeHarness.commands.some(
          (command) => command.type === "thread.pull-request-automation.set",
        ),
      ).toBe(true);
    });
  });
});
