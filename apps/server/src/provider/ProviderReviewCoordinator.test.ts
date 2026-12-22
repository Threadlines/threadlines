import {
  GitCommandError,
  type OrchestrationCommand,
  type OrchestrationThreadShell,
  OutsideAgentConnectionId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderStartReviewInput,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { describe, expect, it, vi } from "vite-plus/test";

import { ProviderValidationError } from "./Errors.ts";
import {
  formatProviderReviewPrompt,
  formatProviderReviewRequest,
  startProviderReviewForThread,
} from "./ProviderReviewCoordinator.ts";

const THREAD_ID = ThreadId.make("thread-review");
const PROJECT_ID = ProjectId.make("project-review");
const CODEX_INSTANCE_ID = ProviderInstanceId.make("codex");
const CODEX_DRIVER = ProviderDriverKind.make("codex");
const NOW = "2026-07-09T00:00:00.000Z";
const MODEL_SELECTION = {
  instanceId: CODEX_INSTANCE_ID,
  model: "gpt-5.6-sol",
} as const;

function makeThreadShell(
  overrides: Partial<OrchestrationThreadShell> = {},
): OrchestrationThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Review commit",
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "main",
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: NOW,
    updatedAt: NOW,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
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

function reviewInput(overrides: Partial<ProviderStartReviewInput> = {}): ProviderStartReviewInput {
  return {
    threadId: THREAD_ID,
    target: { type: "commit", sha: "abc123", title: "Fix the bug" },
    delivery: "inline",
    cwd: "/tmp/review-project",
    modelSelection: MODEL_SELECTION,
    runtimeMode: "full-access",
    ...overrides,
  };
}

function codexInstanceInfo() {
  return {
    instanceId: CODEX_INSTANCE_ID,
    driverKind: CODEX_DRIVER,
    displayName: "Codex",
    enabled: true,
    continuationIdentity: {
      driverKind: CODEX_DRIVER,
      continuationKey: "codex:instance:codex",
    },
  } as const;
}

describe("startProviderReviewForThread", () => {
  it("materializes a new draft before starting its first provider review", async () => {
    let threadShell: OrchestrationThreadShell | undefined;
    const commands: OrchestrationCommand[] = [];
    const startReview = vi.fn(() =>
      Effect.sync(() => {
        if (threadShell?.session) {
          threadShell = makeThreadShell({
            ...threadShell,
            session: {
              ...threadShell.session,
              providerThreadId: "provider-thread-from-runtime",
            },
          });
        }
        return {
          threadId: THREAD_ID,
          turnId: TurnId.make("turn-review"),
          reviewThreadId: "codex-review-thread",
          delivery: "inline" as const,
        };
      }),
    );
    const input = reviewInput({
      bootstrap: {
        projectId: PROJECT_ID,
        title: "Review: Fix the bug",
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        createdAt: NOW,
      },
    });

    const result = await Effect.runPromise(
      startProviderReviewForThread(input, {
        projectionSnapshotQuery: {
          getThreadShellById: () =>
            Effect.succeed(threadShell ? Option.some(threadShell) : Option.none()),
        },
        orchestrationEngine: {
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              if (command.type === "thread.create") {
                threadShell = makeThreadShell({
                  title: command.title,
                  modelSelection: command.modelSelection,
                  runtimeMode: command.runtimeMode,
                  interactionMode: command.interactionMode,
                  branch: command.branch,
                  worktreePath: command.worktreePath,
                  ...(command.worktreeOrigin !== undefined
                    ? { worktreeOrigin: command.worktreeOrigin }
                    : {}),
                  createdAt: command.createdAt,
                  updatedAt: command.createdAt,
                });
              } else if (command.type === "thread.session.set" && threadShell) {
                threadShell = makeThreadShell({
                  ...threadShell,
                  session: command.session,
                  updatedAt: command.createdAt,
                });
              }
              return { sequence: commands.length };
            }),
        },
        providerService: {
          listSessions: () => Effect.succeed([]),
          earlyStartInFlight: () => Effect.succeed(undefined),
          stopSession: () => Effect.void,
          getCapabilities: () =>
            Effect.succeed({ sessionModelSwitch: "in-session", reviewStart: "supported" }),
          getInstanceInfo: () => Effect.succeed(codexInstanceInfo()),
          startReview,
        },
      }),
    );

    expect(result.turnId).toBe("turn-review");
    expect(commands.map((command) => command.type)).toEqual([
      "thread.create",
      "thread.message.user.record",
      "thread.session.set",
      // What the review's words are stamped with.
      "thread.sent-model.record",
      "thread.session.set",
    ]);
    const reviewMessage = commands.find((command) => command.type === "thread.message.user.record");
    expect(reviewMessage).toMatchObject({
      type: "thread.message.user.record",
      threadId: THREAD_ID,
      text: "Review commit abc123: Fix the bug",
    });
    expect(startReview).toHaveBeenCalledWith({
      threadId: THREAD_ID,
      target: input.target,
      delivery: "inline",
      cwd: "/tmp/review-project",
      modelSelection: MODEL_SELECTION,
      runtimeMode: "full-access",
    });
    expect(threadShell?.session).toMatchObject({
      status: "running",
      activeTurnId: "turn-review",
      providerInstanceId: CODEX_INSTANCE_ID,
      providerThreadId: "provider-thread-from-runtime",
    });
    // No runtime was live, so the review launched the agent: the chat said so
    // until the review started.
    const sessionWrites = commands.flatMap((command) =>
      command.type === "thread.session.set" ? [command.session] : [],
    );
    expect(sessionWrites.map((session) => session.startup ?? null)).toEqual([
      { phase: "launching", providerInstanceId: CODEX_INSTANCE_ID },
      null,
    ]);
  });

  it("rejects an unsupported provider before creating a draft or starting a session", async () => {
    const commands: OrchestrationCommand[] = [];
    const startReview = vi.fn(() => Effect.die("must not start"));
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const input = reviewInput({
      modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
      bootstrap: {
        projectId: PROJECT_ID,
        title: "Review: Fix the bug",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        createdAt: NOW,
      },
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(input, {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.none()),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "unsupported", reviewStart: "unsupported" }),
            getInstanceInfo: () =>
              Effect.succeed({
                instanceId: claudeInstanceId,
                driverKind: claudeDriver,
                displayName: "Claude",
                enabled: true,
                continuationIdentity: {
                  driverKind: claudeDriver,
                  continuationKey: "claudeAgent:instance:claudeAgent",
                },
              }),
            startReview,
          },
        }),
      ),
    );

    expect(error.message).toContain("does not support native code reviews");
    expect(commands).toEqual([]);
    expect(startReview).not.toHaveBeenCalled();
  });

  it("refuses a draft that claims lineage only the server gives", async () => {
    const commands: OrchestrationCommand[] = [];
    const startReview = vi.fn(() => Effect.die("must not start"));
    const input = reviewInput({
      bootstrap: {
        projectId: PROJECT_ID,
        title: "Review: Fix the bug",
        modelSelection: MODEL_SELECTION,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        // A client claiming the thread an outside agent started.
        outsideOrigin: {
          connectionId: OutsideAgentConnectionId.make("connection-1"),
          name: "Claude Code",
        },
        createdAt: NOW,
      },
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(input, {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.none()),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "in-session", reviewStart: "supported" }),
            getInstanceInfo: () => Effect.succeed(codexInstanceInfo()),
            startReview,
          },
        }),
      ),
    );

    expect(error.message).toContain("can't start a thread");
    expect(commands).toEqual([]);
    expect(startReview).not.toHaveBeenCalled();
  });

  it("keeps an existing Claude session authoritative over a pending Codex selection", async () => {
    const commands: OrchestrationCommand[] = [];
    const startReview = vi.fn(() => Effect.die("must not start"));
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const getCapabilities = vi.fn(() =>
      Effect.succeed({
        sessionModelSwitch: "unsupported" as const,
        reviewStart: "unsupported" as const,
      }),
    );
    const threadShell = makeThreadShell({
      modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
      session: {
        threadId: THREAD_ID,
        status: "ready",
        providerName: "claudeAgent",
        providerInstanceId: claudeInstanceId,
        providerSessionId: "session-claude",
        providerThreadId: "provider-thread-claude",
        runtimeMode: "full-access",
        activeTurnId: null,
        pendingBackgroundTaskCount: 0,
        lastError: null,
        updatedAt: NOW,
      },
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(reviewInput(), {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.some(threadShell)),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities,
            getInstanceInfo: () =>
              Effect.succeed({
                instanceId: claudeInstanceId,
                driverKind: claudeDriver,
                displayName: "Claude",
                enabled: true,
                continuationIdentity: {
                  driverKind: claudeDriver,
                  continuationKey: "claudeAgent:instance:claudeAgent",
                },
              }),
            startReview,
          },
        }),
      ),
    );

    expect(error.message).toContain("does not support native code reviews");
    expect(getCapabilities).toHaveBeenCalledWith(claudeInstanceId);
    expect(commands).toEqual([]);
    expect(startReview).not.toHaveBeenCalled();
  });

  it("starts no review when the thread's worktree can't be brought back", async () => {
    const commands: OrchestrationCommand[] = [];
    const threadShell = makeThreadShell({ worktreePath: "/tmp/review-project" });
    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(reviewInput(), {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.some(threadShell)),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "in-session", reviewStart: "supported" }),
            getInstanceInfo: () => Effect.succeed(codexInstanceInfo()),
            startReview: () => Effect.die("must not start"),
          },
          prepareWorktree: (threadId) => {
            expect(threadId).toBe(THREAD_ID);
            return Effect.fail(
              new GitCommandError({
                operation: "restore",
                command: "git worktree",
                cwd: "/tmp/review-project",
                detail: "The saved branch has moved.",
              }),
            );
          },
        }),
      ),
    );
    expect(error.message).toBe("The saved branch has moved.");
    expect(commands).toEqual([]);
  });

  it("rejects a review while the provider session is still starting", async () => {
    const commands: OrchestrationCommand[] = [];
    const startReview = vi.fn(() => Effect.die("must not start"));
    const threadShell = makeThreadShell({
      session: {
        threadId: THREAD_ID,
        status: "starting",
        providerName: "codex",
        providerInstanceId: CODEX_INSTANCE_ID,
        providerSessionId: "session-1",
        providerThreadId: "provider-thread-1",
        runtimeMode: "full-access",
        activeTurnId: null,
        pendingBackgroundTaskCount: 0,
        lastError: null,
        updatedAt: NOW,
      },
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(reviewInput(), {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.some(threadShell)),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "in-session", reviewStart: "supported" }),
            getInstanceInfo: () => Effect.succeed(codexInstanceInfo()),
            startReview,
          },
        }),
      ),
    );

    expect(error.message).toContain("current provider turn");
    expect(commands).toEqual([]);
    expect(startReview).not.toHaveBeenCalled();
  });

  it("rejects a review while provider background tasks are still running", async () => {
    const commands: OrchestrationCommand[] = [];
    const startReview = vi.fn(() => Effect.die("must not start"));
    const threadShell = makeThreadShell({
      session: {
        threadId: THREAD_ID,
        status: "ready",
        providerName: "codex",
        providerInstanceId: CODEX_INSTANCE_ID,
        providerSessionId: "session-1",
        providerThreadId: "provider-thread-1",
        runtimeMode: "full-access",
        activeTurnId: null,
        pendingBackgroundTaskCount: 1,
        lastError: null,
        updatedAt: NOW,
      },
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(reviewInput(), {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.some(threadShell)),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "in-session", reviewStart: "supported" }),
            getInstanceInfo: () => Effect.succeed(codexInstanceInfo()),
            startReview,
          },
        }),
      ),
    );

    expect(error.message).toContain("background tasks");
    expect(commands).toEqual([]);
    expect(startReview).not.toHaveBeenCalled();
  });

  it("persists an error session when provider review startup fails", async () => {
    const commands: OrchestrationCommand[] = [];
    const providerFailure = new ProviderValidationError({
      operation: "ProviderService.startReview",
      issue: "Codex rejected the review request.",
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(reviewInput(), {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.some(makeThreadShell())),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            // The review waits on another account's agent still starting early.
            earlyStartInFlight: () => Effect.succeed(ProviderInstanceId.make("codex-work")),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "in-session", reviewStart: "supported" }),
            getInstanceInfo: () => Effect.succeed(codexInstanceInfo()),
            startReview: () => Effect.fail(providerFailure),
          },
        }),
      ),
    );

    expect(error.message).toContain("Codex rejected the review request");
    expect(commands.map((command) => command.type)).toEqual([
      "thread.message.user.record",
      "thread.session.set",
      "thread.sent-model.record",
      "thread.session.set",
    ]);
    const errorCommand = commands.at(-1);
    expect(errorCommand?.type).toBe("thread.session.set");
    if (errorCommand?.type === "thread.session.set") {
      expect(errorCommand.session.status).toBe("error");
      expect(errorCommand.session.activeTurnId).toBeNull();
      expect(errorCommand.session.lastError).toContain("Codex rejected the review request");
    }
    // While it waited, the chat named the agent starting early; the failed
    // start ended the mark.
    const sessionWrites = commands.flatMap((command) =>
      command.type === "thread.session.set" ? [command.session] : [],
    );
    expect(sessionWrites.map((session) => session.startup ?? null)).toEqual([
      { phase: "launching", providerInstanceId: ProviderInstanceId.make("codex-work") },
      null,
    ]);
  });

  it("runs a supervised read-only prompt review on non-Codex providers when allowPromptFallback is true", async () => {
    let threadShell: OrchestrationThreadShell | undefined;
    const commands: OrchestrationCommand[] = [];
    const startReview = vi.fn(() => Effect.die("must not call native startReview"));
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const claudeSelection = {
      instanceId: claudeInstanceId,
      model: "claude-sonnet-4-6",
    } as const;
    const input = reviewInput({
      cwd: "/tmp/review-worktree",
      modelSelection: claudeSelection,
      runtimeMode: "full-access",
      allowPromptFallback: true,
      bootstrap: {
        projectId: PROJECT_ID,
        title: "Review: Fix the bug",
        modelSelection: claudeSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "threadlines/deadbeef",
        worktreePath: null,
        createdAt: NOW,
      },
    });

    const result = await Effect.runPromise(
      startProviderReviewForThread(input, {
        projectionSnapshotQuery: {
          getThreadShellById: () =>
            Effect.succeed(threadShell ? Option.some(threadShell) : Option.none()),
          getProjectShellById: () =>
            Effect.succeed(
              Option.some({
                id: PROJECT_ID,
                title: "Review Project",
                workspaceRoot: "/tmp/review-project",
                kind: "git",
                defaultModelSelection: null,
                scripts: [],
                createdAt: NOW,
                updatedAt: NOW,
              } as never),
            ),
        },
        orchestrationEngine: {
          dispatch: (command) =>
            Effect.sync(() => {
              commands.push(command);
              if (command.type === "thread.create") {
                threadShell = makeThreadShell({
                  title: command.title,
                  modelSelection: command.modelSelection,
                  runtimeMode: command.runtimeMode,
                  interactionMode: command.interactionMode,
                  branch: command.branch,
                  worktreePath: command.worktreePath,
                  ...(command.worktreeOrigin !== undefined
                    ? { worktreeOrigin: command.worktreeOrigin }
                    : {}),
                  createdAt: command.createdAt,
                  updatedAt: command.createdAt,
                });
              }
              return { sequence: commands.length };
            }),
        },
        providerService: {
          listSessions: () => Effect.succeed([]),
          earlyStartInFlight: () => Effect.succeed(undefined),
          stopSession: () => Effect.void,
          getCapabilities: () =>
            Effect.succeed({ sessionModelSwitch: "unsupported", reviewStart: "unsupported" }),
          getInstanceInfo: () =>
            Effect.succeed({
              instanceId: claudeInstanceId,
              driverKind: claudeDriver,
              displayName: "Claude",
              enabled: true,
              continuationIdentity: {
                driverKind: claudeDriver,
                continuationKey: "claudeAgent:instance:claudeAgent",
              },
            }),
          startReview,
        },
      }),
    );

    expect(result).toEqual({
      threadId: THREAD_ID,
      turnId: null,
      reviewThreadId: THREAD_ID,
      delivery: "inline",
      mode: "prompt",
    });
    expect(startReview).not.toHaveBeenCalled();
    expect(commands.map((command) => command.type)).toEqual(["thread.create", "thread.turn.start"]);
    const createCommand = commands[0];
    expect(createCommand).toMatchObject({
      type: "thread.create",
      worktreePath: "/tmp/review-worktree",
      worktreeOrigin: { kind: "existing" },
      runtimeMode: "approval-required",
    });
    const turnStartCommand = commands[1];
    expect(turnStartCommand).toMatchObject({
      type: "thread.turn.start",
      threadId: THREAD_ID,
      modelSelection: claudeSelection,
      participantId: null,
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
    if (turnStartCommand?.type === "thread.turn.start") {
      expect(turnStartCommand.message.text).toContain("Do not modify, format, or commit any files");
      expect(turnStartCommand.message.text).toContain("abc123");
    }
  });

  it("rejects a disabled provider instance before creating a review thread", async () => {
    const commands: OrchestrationCommand[] = [];
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const input = reviewInput({
      allowPromptFallback: true,
      modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
      bootstrap: {
        projectId: PROJECT_ID,
        title: "Review: Fix the bug",
        modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: "main",
        worktreePath: null,
        createdAt: NOW,
      },
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(input, {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.none()),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "unsupported", reviewStart: "unsupported" }),
            getInstanceInfo: () =>
              Effect.succeed({
                instanceId: claudeInstanceId,
                driverKind: claudeDriver,
                displayName: "Claude",
                enabled: false,
                continuationIdentity: {
                  driverKind: claudeDriver,
                  continuationKey: "claudeAgent:instance:claudeAgent",
                },
              }),
            startReview: () => Effect.die("must not start"),
          },
        }),
      ),
    );

    expect(error.message).toContain("is disabled");
    expect(commands).toEqual([]);
  });

  it("keeps an existing Claude session model authoritative over a mismatched pending selection even with allowPromptFallback", async () => {
    const commands: OrchestrationCommand[] = [];
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const claudeSelection = { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" } as const;
    const threadShell = makeThreadShell({
      modelSelection: claudeSelection,
      runtimeMode: "full-access",
      interactionMode: "plan",
      branch: "threadlines/deadbeef",
      worktreePath: "/tmp/review-worktree",
      session: {
        threadId: THREAD_ID,
        status: "ready",
        providerName: "claudeAgent",
        providerInstanceId: claudeInstanceId,
        providerSessionId: "session-claude",
        providerThreadId: "provider-thread-claude",
        runtimeMode: "full-access",
        activeTurnId: null,
        pendingBackgroundTaskCount: 0,
        lastError: null,
        updatedAt: NOW,
      },
    });

    await Effect.runPromise(
      startProviderReviewForThread(
        reviewInput({ cwd: "/tmp/review-worktree", allowPromptFallback: true }),
        {
          projectionSnapshotQuery: {
            getThreadShellById: () => Effect.succeed(Option.some(threadShell)),
          },
          orchestrationEngine: {
            dispatch: (command) =>
              Effect.sync(() => {
                commands.push(command);
                return { sequence: commands.length };
              }),
          },
          providerService: {
            listSessions: () => Effect.succeed([]),
            earlyStartInFlight: () => Effect.succeed(undefined),
            stopSession: () => Effect.void,
            getCapabilities: () =>
              Effect.succeed({ sessionModelSwitch: "unsupported", reviewStart: "unsupported" }),
            getInstanceInfo: () =>
              Effect.succeed({
                instanceId: claudeInstanceId,
                driverKind: claudeDriver,
                displayName: "Claude",
                enabled: true,
                continuationIdentity: {
                  driverKind: claudeDriver,
                  continuationKey: "claudeAgent:instance:claudeAgent",
                },
              }),
            startReview: () => Effect.die("must not start"),
          },
        },
      ),
    );

    expect(commands.map((command) => command.type)).toEqual([
      "thread.runtime-mode.set",
      "thread.interaction-mode.set",
      "thread.checkout.select",
      "thread.turn.start",
    ]);
    expect(commands[0]).toMatchObject({
      type: "thread.runtime-mode.set",
      runtimeMode: "approval-required",
    });
    expect(commands[1]).toMatchObject({
      type: "thread.interaction-mode.set",
      interactionMode: "default",
    });
    expect(commands[2]).toMatchObject({
      type: "thread.checkout.select",
      branch: "threadlines/deadbeef",
      worktreePath: "/tmp/review-worktree",
      existingWorktree: true,
    });
    expect(commands[3]).toMatchObject({
      type: "thread.turn.start",
      modelSelection: claudeSelection,
      runtimeMode: "approval-required",
      interactionMode: "default",
    });
  });

  it("rejects prompt-backed reviews on an existing thread when input.cwd does not match the thread workspace", async () => {
    const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
    const claudeDriver = ProviderDriverKind.make("claudeAgent");
    const threadShell = makeThreadShell({
      modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
      worktreePath: "/tmp/worktree-a",
    });

    const error = await Effect.runPromise(
      Effect.flip(
        startProviderReviewForThread(
          reviewInput({
            cwd: "/tmp/worktree-b",
            modelSelection: { instanceId: claudeInstanceId, model: "claude-sonnet-4-6" },
            allowPromptFallback: true,
          }),
          {
            projectionSnapshotQuery: {
              getThreadShellById: () => Effect.succeed(Option.some(threadShell)),
              getProjectShellById: () =>
                Effect.succeed(
                  Option.some({
                    id: PROJECT_ID,
                    workspaceRoot: "/tmp/review-project",
                  } as never),
                ),
            },
            orchestrationEngine: {
              dispatch: () => Effect.die("must not dispatch"),
            },
            providerService: {
              listSessions: () => Effect.succeed([]),
              earlyStartInFlight: () => Effect.succeed(undefined),
              stopSession: () => Effect.void,
              getCapabilities: () =>
                Effect.succeed({ sessionModelSwitch: "unsupported", reviewStart: "unsupported" }),
              getInstanceInfo: () =>
                Effect.succeed({
                  instanceId: claudeInstanceId,
                  driverKind: claudeDriver,
                  displayName: "Claude",
                  enabled: true,
                  continuationIdentity: {
                    driverKind: claudeDriver,
                    continuationKey: "claudeAgent:instance:claudeAgent",
                  },
                }),
              startReview: () => Effect.die("must not start"),
            },
          },
        ),
      ),
    );

    expect(error.message).toContain("different checkout");
  });
});

describe("formatProviderReviewPrompt", () => {
  it("formats read-only review prompts with staged+untracked diff guidance and safely quoted Git refs", () => {
    const uncommitted = formatProviderReviewPrompt({ type: "uncommittedChanges" });
    expect(uncommitted).toContain("Do not modify, format, or commit any files");
    expect(uncommitted).toContain("git diff HEAD");
    expect(uncommitted).toContain("untracked files");
    expect(
      formatProviderReviewPrompt({ type: "baseBranch", branch: "feat/$(whoami)'x" }),
    ).toContain("git diff 'feat/$(whoami)'\\''x...HEAD' --");
    expect(formatProviderReviewPrompt({ type: "commit", sha: "abc1234", title: "Fix" })).toContain(
      "git show 'abc1234' --",
    );
    expect(formatProviderReviewPrompt({ type: "custom", instructions: "Check auth" })).toContain(
      "Check auth",
    );
  });
});

describe("formatProviderReviewRequest", () => {
  it("describes each native review target as visible user input", () => {
    expect(formatProviderReviewRequest({ type: "uncommittedChanges" })).toBe(
      "Review the current working tree changes",
    );
    expect(formatProviderReviewRequest({ type: "baseBranch", branch: "main" })).toBe(
      "Review changes against main",
    );
    expect(
      formatProviderReviewRequest({
        type: "commit",
        sha: "1234567890abcdef",
        title: "Prevent stale review state",
      }),
    ).toBe("Review commit 1234567890ab: Prevent stale review state");
    expect(
      formatProviderReviewRequest({
        type: "custom",
        instructions: "Review only the cancellation path",
      }),
    ).toBe("Review only the cancellation path");
  });
});
