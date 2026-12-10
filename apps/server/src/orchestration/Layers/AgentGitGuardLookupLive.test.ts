import {
  DEFAULT_SERVER_SETTINGS,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  type ServerSettings,
} from "@threadlines/contracts";
import { participantSessionKey } from "@threadlines/shared/threadParticipants";
import * as Effect from "effect/Effect";
import { HttpRouter } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import { ANTIGRAVITY_THREAD_GOALS } from "../../provider/acp/AntigravityAcpSupport.ts";
import { agentGitGuardLookup } from "../../provider/agentGitGuardLookup.ts";
import {
  agentGitGuardEndpointUrl,
  agentGitGuardRouteLayer,
} from "../../provider/agentGitGuardRoute.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { AnalyticsService } from "../../telemetry/Services/AnalyticsService.ts";
import { outsideWorkLookup } from "../../provider/outsideWorkLookup.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import { AgentGitGuardLookupLive } from "./AgentGitGuardLookupLive.ts";

const THREAD_A = ThreadId.make("11111111-1111-4111-8111-111111111111");
const THREAD_B = ThreadId.make("22222222-2222-4222-8222-222222222222");
const PROJECT_A = ProjectId.make("project-git-guard-a");
const PROJECT_B = ProjectId.make("project-git-guard-b");
const AGENT_B = ThreadParticipantId.make("33333333-3333-4333-8333-333333333333");

function makeShell(overrides: Partial<OrchestrationThreadShell> = {}): OrchestrationThreadShell {
  return {
    id: THREAD_A,
    projectId: PROJECT_A,
    title: "Test thread",
    modelSelection: {
      instanceId: "claudeAgent" as never,
      model: "claude-sonnet-4-6",
    },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: "feat/test",
    worktreePath: null,
    parentThreadId: null,
    attachedToParent: false,
    remoteOrigin: null,
    scheduledRun: null,
    outsideOrigin: null,
    outsideWork: null,
    goal: null,
    latestTurn: null,
    session: null,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    archivedAt: null,
    deletedAt: null,
    ...overrides,
  } as unknown as OrchestrationThreadShell;
}

function makeDetail(
  shell: OrchestrationThreadShell,
  messages: ReadonlyArray<Record<string, unknown>> = [],
): OrchestrationThread {
  return {
    ...shell,
    messages,
    queuedFollowUps: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    participants: [],
    agentRequests: { open: [], chainEpoch: 0 },
  } as unknown as OrchestrationThread;
}

function makeTestLayer(input: {
  readonly getSettings: () => ServerSettings;
  readonly shells: Map<ThreadId, OrchestrationThreadShell>;
  readonly details?: Map<ThreadId, OrchestrationThread>;
  readonly onShellRead?: () => void;
}) {
  const settingsLayer = Layer.succeed(ServerSettingsService, {
    getSettings: Effect.sync(() => input.getSettings()),
  } as never);
  const snapshotsLayer = Layer.succeed(ProjectionSnapshotQuery, {
    getThreadShellById: (threadId: ThreadId) =>
      Effect.sync(() => {
        input.onShellRead?.();
        const found = input.shells.get(threadId);
        return found ? Option.some(found) : Option.none();
      }),
    getThreadDetailById: (threadId: ThreadId) =>
      Effect.sync(() => {
        const found = input.details?.get(threadId);
        return found ? Option.some(found) : Option.none();
      }),
  } as never);

  return AgentGitGuardLookupLive.pipe(Layer.provide(Layer.mergeAll(settingsLayer, snapshotsLayer)));
}

describe("AgentGitGuardLookupLive", () => {
  afterEach(() => {
    agentGitGuardLookup.clearSessionState(THREAD_A);
    agentGitGuardLookup.clearSessionState(THREAD_B);
    agentGitGuardLookup.clearSessionState(participantSessionKey(THREAD_A, AGENT_B));
  });

  it("fast-paths read-only commands without reading thread shells", async () => {
    let shellReads = 0;
    const layer = makeTestLayer({
      getSettings: () => ({
        ...DEFAULT_SERVER_SETTINGS,
        agentGitBlockPushIn: ["chats"],
      }),
      shells: new Map([[THREAD_A, makeShell()]]),
      onShellRead: () => {
        shellReads += 1;
      },
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const verdict = yield* agentGitGuardLookup.checkCommand({
          sessionKey: THREAD_A,
          command: "git status && gh pr view 1256",
          dialect: "posix",
        });
        expect(verdict).toEqual({ allowed: true });
        expect(shellReads).toBe(0);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("enforces per-project overrides including explicit empty relaxations", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      agentGitBlockPushIn: ["scheduledTasks"],
      agentGitBlockAiTrailers: true,
      sourceControlProjectOverrides: {
        [PROJECT_A]: {
          agentGitBlockPushIn: [],
          agentGitBlockAiTrailers: false,
        },
      },
    };
    const shells = new Map<ThreadId, OrchestrationThreadShell>([
      [
        THREAD_A,
        makeShell({
          id: THREAD_A,
          projectId: PROJECT_A,
          scheduledRun: { taskId: "task-1" as never, taskName: "Nightly", slotUtc: "2026-12-08" },
        }),
      ],
      [
        THREAD_B,
        makeShell({
          id: THREAD_B,
          projectId: PROJECT_B,
          scheduledRun: { taskId: "task-2" as never, taskName: "Nightly", slotUtc: "2026-12-08" },
        }),
      ],
    ]);

    const layer = makeTestLayer({ getSettings: () => settings, shells });
    await Effect.runPromise(
      Effect.gen(function* () {
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_A,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toEqual({ allowed: true });
        expect(yield* agentGitGuardLookup.isAttributionBlocked(THREAD_A)).toBe(false);

        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_B,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toMatchObject({ allowed: false, rule: "push", matchingScopes: ["scheduledTasks"] });
        expect(yield* agentGitGuardLookup.isAttributionBlocked(THREAD_B)).toBe(true);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("scopes room goals to the owning participant and honors pending goals before projection", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      agentGitBlockPushIn: ["goals"],
    };
    const shells = new Map<ThreadId, OrchestrationThreadShell>([
      [
        THREAD_A,
        makeShell({
          id: THREAD_A,
          goal: {
            threadId: THREAD_A,
            objective: "Ship",
            status: "active",
            participantId: AGENT_B,
            providerInstanceId: "claudeAgent" as never,
            provider: ProviderDriverKind.make("claudeAgent"),
            tokenBudget: null,
            tokensUsed: 0,
            timeUsedSeconds: 0,
            createdAt: "2026-12-08T00:00:00.000Z",
            updatedAt: "2026-12-08T00:00:00.000Z",
          },
        }),
      ],
      [THREAD_B, makeShell({ id: THREAD_B, goal: null })],
    ]);

    const layer = makeTestLayer({ getSettings: () => settings, shells });
    await Effect.runPromise(
      Effect.gen(function* () {
        // Primary in the same room does NOT own AGENT_B's goal.
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_A,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toEqual({ allowed: true });

        // AGENT_B owns the active goal and is blocked.
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: participantSessionKey(THREAD_A, AGENT_B),
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toMatchObject({ allowed: false, rule: "push", matchingScopes: ["goals"] });

        // Pending goal protects the very first tool call before thread.goal projects.
        agentGitGuardLookup.setPendingGoal(THREAD_B, "goal-token-1");
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_B,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toMatchObject({ allowed: false, rule: "push", matchingScopes: ["goals"] });

        agentGitGuardLookup.clearPendingGoal(THREAD_B, "goal-token-1");
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_B,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toEqual({ allowed: true });
      }).pipe(Effect.provide(layer)),
    );
  });

  it("tracks tokened active turns so late turn completions cannot wipe a newer turn", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      agentGitBlockPushIn: ["scheduledTasks"],
    };
    const shells = new Map<ThreadId, OrchestrationThreadShell>([[THREAD_A, makeShell()]]);
    const layer = makeTestLayer({ getSettings: () => settings, shells });

    await Effect.runPromise(
      Effect.gen(function* () {
        agentGitGuardLookup.setActiveTurn(THREAD_A, {
          token: MessageId.make("msg-1"),
          origin: "person",
          fromThreadKind: undefined,
          scheduledTaskId: undefined,
          continuesPerson: true,
        });
        agentGitGuardLookup.bindActiveTurnId(
          THREAD_A,
          MessageId.make("msg-1"),
          TurnId.make("turn-1"),
        );

        // Turn 2 starts as a scheduled follow-up before late completion of Turn 1 arrives.
        agentGitGuardLookup.setActiveTurn(THREAD_A, {
          token: MessageId.make("msg-2"),
          origin: "task",
          fromThreadKind: undefined,
          scheduledTaskId: "task-9",
          continuesPerson: false,
        });
        agentGitGuardLookup.bindActiveTurnId(
          THREAD_A,
          MessageId.make("msg-2"),
          TurnId.make("turn-2"),
        );

        // Late completion for turn-1 must NOT wipe turn-2.
        agentGitGuardLookup.clearActiveTurnByTurnId(THREAD_A, TurnId.make("turn-1"));
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_A,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toMatchObject({ allowed: false, rule: "push", matchingScopes: ["scheduledTasks"] });

        // Completion for turn-2 clears it cleanly back to chats.
        agentGitGuardLookup.clearActiveTurnByTurnId(THREAD_A, TurnId.make("turn-2"));
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_A,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toEqual({ allowed: true });

        // Fast completion before bindActiveTurnId must immediately clear once bound.
        agentGitGuardLookup.setActiveTurn(THREAD_A, {
          token: MessageId.make("msg-3"),
          origin: "task",
          fromThreadKind: undefined,
          scheduledTaskId: "task-10",
          continuesPerson: false,
        });
        agentGitGuardLookup.clearActiveTurnByTurnId(THREAD_A, TurnId.make("turn-3"));
        agentGitGuardLookup.bindActiveTurnId(
          THREAD_A,
          MessageId.make("msg-3"),
          TurnId.make("turn-3"),
        );
        expect(agentGitGuardLookup.getActiveTurn(THREAD_A)).toBeUndefined();
      }).pipe(Effect.provide(layer)),
    );
  });

  it("attributes legacy goals without participantId to the slot holder and fails attribution closed on missing thread", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      agentGitBlockPushIn: ["goals"],
      agentGitBlockAiTrailers: true,
    };
    const legacyGoalShell = makeShell({
      id: THREAD_A,
      session: { participantId: AGENT_B } as never,
      goal: {
        threadId: THREAD_A,
        objective: "Legacy room goal",
        status: "active",
        providerInstanceId: "claudeAgent" as never,
        provider: ProviderDriverKind.make("claudeAgent"),
        tokenBudget: null,
        tokensUsed: 0,
        timeUsedSeconds: 0,
        createdAt: "2026-12-08T00:00:00.000Z",
        updatedAt: "2026-12-08T00:00:00.000Z",
      },
    });
    const layer = makeTestLayer({
      getSettings: () => settings,
      shells: new Map([[THREAD_A, legacyGoalShell]]),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        // Slot holder AGENT_B owns the legacy goal, not primary.
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: participantSessionKey(THREAD_A, AGENT_B),
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toMatchObject({ allowed: false, rule: "push", matchingScopes: ["goals"] });
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_A,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toEqual({ allowed: true });

        // Missing thread with trailer blocking configured -> fail closed.
        expect(yield* agentGitGuardLookup.isAttributionBlocked(THREAD_B)).toBe(true);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("detects person takeover on a scheduledRun thread and fails closed on missing shell when rules exist", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      agentGitBlockPushIn: ["scheduledTasks"],
    };
    const scheduledShell = makeShell({
      id: THREAD_A,
      scheduledRun: { taskId: "task-1" as never, taskName: "Nightly", slotUtc: "2026-12-08" },
    });
    const detailWithHumanReply = makeDetail(scheduledShell, [
      {
        id: MessageId.make("user-takeover"),
        role: "user",
        composer: "typed",
        sentFrom: { kind: "desktop", name: "Mac" },
      },
    ]);
    const layer = makeTestLayer({
      getSettings: () => settings,
      shells: new Map([[THREAD_A, scheduledShell]]),
      details: new Map([[THREAD_A, detailWithHumanReply]]),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        // Human replied in scheduled thread -> treated as chats, allowed.
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_A,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toEqual({ allowed: true });

        // Missing shell (THREAD_B not in map) while a push rule is configured -> fail closed.
        expect(
          yield* agentGitGuardLookup.checkCommand({
            sessionKey: THREAD_B,
            command: "git push origin feat",
            dialect: "posix",
          }),
        ).toMatchObject({ allowed: false, rule: "push" });
        expect(yield* agentGitGuardLookup.hasAnyRestriction(THREAD_B)).toBe(true);
        // THREAD_A is a person takeover (chats), not restricted by scheduledTasks rule.
        expect(yield* agentGitGuardLookup.hasAnyRestriction(THREAD_A)).toBe(false);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("reports hasAnyRestriction as false when no rules are configured anywhere", async () => {
    const layer = makeTestLayer({
      getSettings: () => DEFAULT_SERVER_SETTINGS,
      shells: new Map(),
    });
    await Effect.runPromise(
      Effect.gen(function* () {
        expect(yield* agentGitGuardLookup.hasAnyRestriction(THREAD_B)).toBe(false);
      }).pipe(Effect.provide(layer)),
    );
  });

  it("forwards goal context after /goal in Antigravity native goal prompts", () => {
    const action = ANTIGRAVITY_THREAD_GOALS.setGoal({
      input: {
        threadId: THREAD_A,
        origin: "user",
        objective: "Fix flaky test",
        context: "<agent_git_rules>\n- Do not run `git push`.\n</agent_git_rules>",
      },
      current: null,
    });
    expect("error" in action).toBe(false);
    if (!("error" in action)) {
      expect(action.prompt).toBe(
        "/goal Fix flaky test\n\n<agent_git_rules>\n- Do not run `git push`.\n</agent_git_rules>",
      );
    }
  });

  it("authenticates POST /internal/agent-git-guard and evaluates live rules for the token's session", async () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      agentGitBlockPushIn: ["chats"],
    };
    const layer = makeTestLayer({
      getSettings: () => settings,
      shells: new Map([[THREAD_A, makeShell({ id: THREAD_A })]]),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const credential = yield* mcpSessionRegistry.credentialFor({
          sessionKey: THREAD_A,
          browser: false,
          room: false,
        });
        const { handler, dispose } = HttpRouter.toWebHandler(agentGitGuardRouteLayer);
        const endpoint = agentGitGuardEndpointUrl(3773);
        try {
          const unauth = yield* Effect.promise(() =>
            handler(
              new Request(endpoint, {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ command: "git push origin feat", dialect: "posix" }),
              }),
            ),
          );
          expect(unauth.status).toBe(401);

          const badPayload = yield* Effect.promise(() =>
            handler(
              new Request(endpoint, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${credential.token}`,
                },
                body: JSON.stringify({ dialect: "posix" }),
              }),
            ),
          );
          expect(badPayload.status).toBe(400);

          const blocked = yield* Effect.promise(() =>
            handler(
              new Request(endpoint, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${credential.token}`,
                },
                body: JSON.stringify({ command: "git push origin feat", dialect: "posix" }),
              }),
            ),
          );
          expect(blocked.status).toBe(200);
          expect(yield* Effect.promise(() => blocked.json())).toMatchObject({
            allowed: false,
            rule: "push",
          });

          const allowed = yield* Effect.promise(() =>
            handler(
              new Request(endpoint, {
                method: "POST",
                headers: {
                  "content-type": "application/json",
                  authorization: `Bearer ${credential.token}`,
                },
                body: JSON.stringify({ command: "git status", dialect: "posix" }),
              }),
            ),
          );
          expect(allowed.status).toBe(200);
          expect(yield* Effect.promise(() => allowed.json())).toEqual({ allowed: true });
        } finally {
          yield* Effect.promise(() => dispose());
          yield* mcpSessionRegistry.revoke(THREAD_A, credential.generation);
        }
      }).pipe(Effect.provide(layer)),
    );
  });

  it("enforces device shell redirects on POST /internal/agent-git-guard only when device tools are enabled", async () => {
    let settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      enableDevices: true,
      agentDeviceAccess: true,
    };
    const recorded: Array<{
      readonly event: string;
      readonly properties: Readonly<Record<string, unknown>> | undefined;
    }> = [];
    const layer = Layer.mergeAll(
      makeTestLayer({
        getSettings: () => settings,
        shells: new Map([[THREAD_A, makeShell({ id: THREAD_A })]]),
      }).pipe(
        Layer.provide(
          Layer.succeed(AnalyticsService, {
            record: (event, properties) =>
              Effect.sync(() => {
                recorded.push({ event, properties });
              }),
            flush: Effect.void,
            consent: {
              isEnabledSync: () => true,
              onDisabled: () => () => {},
            },
          }),
        ),
      ),
    );

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          let markedSession: ThreadId | null = null;
          yield* outsideWorkLookup.provide((sessionKey) =>
            Effect.succeed(markedSession === sessionKey),
          );

          const withDevice = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD_A,
            browser: false,
            room: false,
            device: true,
            toolDirectory: "/tmp/shared-opencode-dir",
          });
          const siblingInSharedDir = yield* mcpSessionRegistry.credentialFor({
            sessionKey: THREAD_B,
            browser: false,
            room: false,
            device: false,
            toolDirectory: "/tmp/shared-opencode-dir",
          });
          const { handler, dispose } = HttpRouter.toWebHandler(agentGitGuardRouteLayer);
          const endpoint = agentGitGuardEndpointUrl(3773);
          const post = (token: string, command: string) =>
            Effect.promise(() =>
              handler(
                new Request(endpoint, {
                  method: "POST",
                  headers: {
                    "content-type": "application/json",
                    authorization: `Bearer ${token}`,
                  },
                  body: JSON.stringify({ command, dialect: "posix" }),
                }),
              ),
            ).pipe(Effect.flatMap((res) => Effect.promise(() => res.json())));

          try {
            expect(yield* post(withDevice.token, "emulator -avd Pixel_9")).toMatchObject({
              allowed: false,
              rule: "android-emulator-windowed",
            });
            expect(yield* post(withDevice.token, "emulator -avd Pixel_9 -no-window")).toEqual({
              allowed: true,
            });
            expect(yield* post(withDevice.token, "open -a Simulator")).toMatchObject({
              allowed: false,
              rule: "ios-simulator-app",
            });
            expect(yield* post(siblingInSharedDir.token, "emulator -avd Pixel_9")).toEqual({
              allowed: true,
            });

            // A sibling outside-work mark in the same shared toolDirectory disables the redirect.
            markedSession = THREAD_B;
            expect(yield* post(withDevice.token, "emulator -avd Pixel_9")).toEqual({
              allowed: true,
            });
            markedSession = null;

            settings = { ...settings, agentDeviceAccess: false };
            expect(yield* post(withDevice.token, "emulator -avd Pixel_9")).toEqual({
              allowed: true,
            });
          } finally {
            yield* Effect.promise(() => dispose());
            yield* mcpSessionRegistry.revoke(THREAD_A, withDevice.generation);
            yield* mcpSessionRegistry.revoke(THREAD_B, siblingInSharedDir.generation);
          }
        }).pipe(Effect.provide(layer)),
      ),
    );

    expect(recorded).toContainEqual({
      event: "device.shell_redirects",
      properties: { kind: "android-emulator-windowed", provider: "pi", count: 1 },
    });
    expect(recorded).toContainEqual({
      event: "device.shell_redirects",
      properties: { kind: "ios-simulator-app", provider: "pi", count: 1 },
    });
  });
});
