import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Stream from "effect/Stream";
import * as Schema from "effect/Schema";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { describe, it } from "vite-plus/test";
import { SideTurnId, ThreadId, TurnId, type ProviderEvent } from "@threadlines/contracts";
import { spanToTraceRecord } from "@threadlines/shared/observability";
import { sideSessionKey } from "@threadlines/shared/threadParticipants";
import * as CodexErrors from "effect-codex-app-server/errors";
import * as CodexRpc from "effect-codex-app-server/rpc";

import {
  CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
  CODEX_PREVIEW_PANEL_DEVELOPER_INSTRUCTIONS,
} from "../CodexDeveloperInstructions.ts";
import { FILE_LINK_INSTRUCTIONS } from "../fileLinkInstructions.ts";
import { PROGRESS_NOTE_INSTRUCTIONS } from "../progressNoteInstructions.ts";
import { browserDemoInstructions } from "../previewPanelInstructions.ts";
import { CODEX_BROWSER_TOKEN_ENV_VAR } from "../codexAppServerArgs.ts";
import { mcpSessionRegistry } from "../../mcp/McpSessionRegistry.ts";
import { ROOM_REQUEST_DEADLINE } from "../../mcp/roomToolTimeouts.ts";
import { ROOM_TOOL_NAMES } from "../../mcp/roomToolAccess.ts";
import { PROJECT_BRIEF_CLEARED_NOTE, projectBriefHash } from "../projectBriefPreface.ts";
import {
  buildPermissionsApprovalResponse,
  buildTurnStartParams,
  buildTurnSteerParams,
  canIgnoreModelRefreshFailure,
  classifyCodexStderrLine,
  codexRequestTimeoutError,
  enrichCollabAgentToolPayload,
  isNativeThreadForkUnsupportedError,
  isRecoverableThreadResumeError,
  makeCodexStderrLineClassifier,
  makeCodexSessionRuntime,
  type CodexSessionRuntimeShape,
  openCodexThread,
  readCollabChildThreadMetadata,
  readCollabParentTurnId,
  readCollabReceiverThreadIds,
  rememberCollabThreadStartTurn,
  rememberCollabReceiverTurns,
  rollbackCodexThread,
  shouldAcceptCodexNotificationForSession,
  shouldSuppressChildConversationNotification,
  type CodexServerNotification,
} from "./CodexSessionRuntime.ts";
const isCodexAppServerRequestError = Schema.is(CodexErrors.CodexAppServerRequestError);

describe("Codex user input lifecycle", () => {
  for (const action of ["accept", "decline", "cancel", "interrupt"] as const) {
    it(`answers MCP forms with ${action} and keeps invalid answers pending`, async () => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const runtime = yield* makeCodexSessionRuntime({
            threadId: ThreadId.make("local-form-thread"),
            serverPort: 0,
            binaryPath: process.execPath,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
              ...spawner,
              spawn: () =>
                spawner.spawn(
                  ChildProcess.make(
                    process.execPath,
                    [
                      fileURLToPath(
                        new URL(
                          "../../../../../packages/effect-codex-app-server/test/fixtures/codex-app-server-mock-peer.ts",
                          import.meta.url,
                        ),
                      ),
                    ],
                    { env: { ...process.env, CODEX_APP_SERVER_TEST_ELICITATION: "form" } },
                  ),
                ),
            }),
          );
          const requested = yield* Deferred.make<ProviderEvent>();
          const reply = yield* Deferred.make<ProviderEvent>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => {
              if (event.method === "mcpServer/elicitation/request")
                return Deferred.succeed(requested, event);
              if (
                event.method === "item/agentMessage/delta" &&
                (event.payload as { itemId?: string }).itemId === "elicitation-reply"
              )
                return Deferred.succeed(reply, event);
              return Effect.void;
            }),
            Effect.forkScoped,
          );
          yield* runtime.start();
          yield* runtime.sendTurn({ input: "Export" });
          const request = yield* Deferred.await(requested);
          assert.ok(request.requestId);
          const invalid = yield* runtime
            .respondToUserInput(request.requestId, {
              action: "accept",
              content: { count: 8, enabled: true },
            })
            .pipe(Effect.result);
          assert.equal(invalid._tag, "Failure");
          const content = {
            count: 2,
            enabled: false,
            tags: ["code"],
            email: "export+daily@example.test",
          };
          if (action === "accept") {
            for (const email of [
              "@example.test",
              "export@example",
              "export@.test",
              "export@example.",
              "export@example.test@other.test",
              "export @example.test",
              `!@!.${"!.".repeat(100_000)} `,
            ]) {
              yield* runtime
                .respondToUserInput(request.requestId, { action, content: { ...content, email } })
                .pipe(
                  Effect.result,
                  Effect.map((result) => assert.equal(result._tag, "Failure")),
                );
            }
          }
          if (action === "interrupt") yield* runtime.interruptTurn(TurnId.make("turn-1"));
          else yield* runtime.respondToUserInput(request.requestId, { action, content });
          const response = yield* Deferred.await(reply);
          const wire = JSON.parse((response.payload as { delta: string }).delta);
          assert.deepEqual(wire.result, {
            action: action === "interrupt" ? "cancel" : action,
            content: action === "accept" ? content : null,
          });
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
      );
    });
  }
  for (const [input, reason] of [
    ["resolve", "resolved"],
    ["complete", "turn-completed"],
  ] as const) {
    it(`closes a pending question when Codex sends ${reason}`, async () => {
      await Effect.runPromise(
        Effect.gen(function* () {
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const runtime = yield* makeCodexSessionRuntime({
            threadId: ThreadId.make("local-question-thread"),
            serverPort: 0,
            binaryPath: process.execPath,
            cwd: process.cwd(),
            runtimeMode: "full-access",
          }).pipe(
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
              ...spawner,
              spawn: () =>
                spawner.spawn(
                  ChildProcess.make(process.execPath, [
                    fileURLToPath(
                      new URL(
                        "../../../../../packages/effect-codex-app-server/test/fixtures/codex-app-server-mock-peer.ts",
                        import.meta.url,
                      ),
                    ),
                  ]),
                ),
            }),
          );
          const requested = yield* Deferred.make<ProviderEvent>();
          const resolved = yield* Deferred.make<ProviderEvent>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => {
              if (event.method === "item/tool/requestUserInput")
                return Deferred.succeed(requested, event);
              if (event.method === "item/tool/requestUserInput/resolved")
                return Deferred.succeed(resolved, event);
              return Effect.void;
            }),
            Effect.forkScoped,
          );
          yield* runtime.start();
          yield* runtime.sendTurn({ input: "Ask a question" });
          const request = yield* Deferred.await(requested);
          assert.ok(request.requestId);
          assert.equal((request.payload as { isBlocking: boolean }).isBlocking, true);
          yield* runtime.steerTurn({ expectedTurnId: TurnId.make("turn-1"), input });
          const resolution = yield* Deferred.await(resolved);
          assert.equal(resolution.requestId, request.requestId);
          assert.equal(resolution.turnId, request.turnId);
          assert.deepEqual(resolution.payload, { reason });
          const lateAnswer = yield* runtime
            .respondToUserInput(request.requestId, { proceed: ["yes"] })
            .pipe(Effect.result);
          assert.equal(lateAnswer._tag, "Failure");
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      );
    });
  }
});

function makeThreadOpenResponse(
  threadId: string,
): CodexRpc.ClientRequestResponsesByMethod["thread/start"] {
  return {
    cwd: "/tmp/project",
    model: "gpt-5.3-codex",
    modelProvider: "openai",
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: { type: "danger-full-access" },
    thread: {
      id: threadId,
      createdAt: "2026-04-18T00:00:00.000Z",
      source: { session: "cli" },
      turns: [],
      status: {
        state: "idle",
        activeFlags: [],
      },
    },
  } as unknown as CodexRpc.ClientRequestResponsesByMethod["thread/start"];
}

describe("buildTurnStartParams", () => {
  const ownContext = {
    threadlines_controls: {
      kind: "application",
      value: CODEX_PREVIEW_PANEL_DEVELOPER_INSTRUCTIONS,
    },
    threadlines_progress_instructions: { kind: "application", value: PROGRESS_NOTE_INSTRUCTIONS },
    threadlines_file_links_instructions: { kind: "application", value: FILE_LINK_INSTRUCTIONS },
  };

  it("delivers the platform's attached computer tools to Codex even without a collaboration mode", () => {
    for (const mode of ["default", "plan", undefined] as const) {
      const params = Effect.runSync(
        buildTurnStartParams({
          threadId: "provider-thread-controls",
          runtimeMode: "full-access",
          ...(mode ? { interactionMode: mode } : {}),
          computerTools: true,
        }),
      );
      const controls = params.additionalContext?.threadlines_controls;
      assert.equal(controls?.kind, "application");
      assert.ok(controls?.value.includes("mcp__threadlines_browser__browser_snapshot"));
      assert.ok(controls?.value.includes("threadlines-place:plugins.connections"));
      assert.ok(controls?.value.includes("mcp__threadlines_computer__chrome_connect"));
      assert.equal(
        controls?.value.includes("mcp__threadlines_computer__computer_apps"),
        process.platform === "darwin",
      );
      assert.equal(
        Boolean(params.additionalContext?.threadlines_browser_demos),
        mode === "default",
      );
    }
  });

  it("preserves native audio on starts and steers and sends Persistent as a Codex effort", () => {
    const attachments = [{ type: "localAudio", path: "/tmp/clip.wav" }] as const;
    const threadId = "provider-audio";
    const start = Effect.runSync(
      buildTurnStartParams({
        threadId,
        runtimeMode: "approval-required",
        model: "gpt-6.3-astra",
        effort: "persistent",
        interactionMode: "default",
        attachments,
      }),
    );
    assert.deepStrictEqual(start.input, attachments);
    assert.equal(start.effort, "persistent");
    assert.equal(start.collaborationMode?.settings.reasoning_effort, "persistent");
    const steer = Effect.runSync(
      buildTurnSteerParams({
        threadId,
        expectedTurnId: TurnId.make("turn-audio"),
        attachments,
      }),
    );
    assert.deepStrictEqual(steer.input, attachments);
  });

  it("keeps a side answer read-only with no approvals, whatever the thread's mode", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-side",
        runtimeMode: "full-access",
        prompt: "What does this do?",
        interactionMode: "default",
        computerTools: true,
        lockdown: true,
      }),
    );
    assert.equal(params.approvalPolicy, "never");
    assert.deepStrictEqual(params.sandboxPolicy, { type: "readOnly" });
    assert.deepStrictEqual(params.additionalContext, {
      threadlines_file_links_instructions: { kind: "application", value: FILE_LINK_INSTRUCTIONS },
    });
  });

  it("includes plan collaboration mode when requested", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        clientUserMessageId: "message-user-1",
        runtimeMode: "full-access",
        prompt: "Make a plan",
        model: "gpt-5.3-codex",
        effort: "medium",
        interactionMode: "plan",
      }),
    );

    assert.ok(
      !params.collaborationMode?.settings.developer_instructions?.includes(
        "browser_recording_start",
      ),
    );
    assert.deepStrictEqual(params, {
      threadId: "provider-thread-1",
      clientUserMessageId: "message-user-1",
      approvalPolicy: "never",
      sandboxPolicy: {
        type: "dangerFullAccess",
      },
      input: [
        {
          type: "text",
          text: "Make a plan",
        },
      ],
      model: "gpt-5.3-codex",
      effort: "medium",
      additionalContext: ownContext,
      collaborationMode: {
        mode: "plan",
        settings: {
          model: "gpt-5.3-codex",
          reasoning_effort: "medium",
          developer_instructions: CODEX_PLAN_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
    });
  });

  it("preserves the model default reasoning effort in default collaboration mode", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "auto-accept-edits",
        prompt: "Implement it",
        model: "gpt-5.3-codex",
        interactionMode: "default",
        attachments: [
          {
            type: "image",
            url: "data:image/png;base64,abc",
          },
        ],
      }),
    );

    assert.deepStrictEqual(params, {
      threadId: "provider-thread-1",
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
      sandboxPolicy: {
        type: "workspaceWrite",
      },
      input: [
        {
          type: "text",
          text: "Implement it",
        },
        {
          type: "image",
          url: "data:image/png;base64,abc",
        },
      ],
      additionalContext: {
        ...ownContext,
        threadlines_browser_demos: { kind: "application", value: browserDemoInstructions() },
      },
      model: "gpt-5.3-codex",
      collaborationMode: {
        mode: "default",
        settings: {
          model: "gpt-5.3-codex",
          developer_instructions: CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
        },
      },
    });
  });

  it("sends selected skills as structured app-server input", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "full-access",
        prompt: "Use $review to inspect this",
        skills: [
          {
            type: "skill",
            name: "review",
            path: "/tmp/project/.codex/skills/review/SKILL.md",
          },
        ],
      }),
    );

    assert.deepStrictEqual(params.input, [
      {
        type: "text",
        text: "Use $review to inspect this",
      },
      {
        type: "skill",
        name: "review",
        path: "/tmp/project/.codex/skills/review/SKILL.md",
      },
    ]);
  });

  it("sends the instructions for every tool as context each Codex version keeps whole, never to a side answer", () => {
    const paramsFor = (input: { readonly lockdown?: boolean }) =>
      Effect.runSync(
        buildTurnStartParams({
          threadId: "provider-thread-1",
          runtimeMode: "full-access",
          prompt: "Every weekday at 9, review yesterday's commits",
          interactionMode: "default",
          scheduleTools: true,
          managedWorktree: true,
          agentPageAssetsDir: "/tmp/threadlines-page-assets/thread-1",
          commandRequests: true,
          deviceTools: true,
          computerTools: true,
          guide: true,
          ...input,
        }),
      );

    const normal = paramsFor({});
    const context = normal.additionalContext ?? {};
    assert.deepStrictEqual(Object.keys(context).toSorted(), [
      "threadlines_browser_demos",
      "threadlines_commands_instructions",
      "threadlines_controls",
      "threadlines_devices_instructions",
      "threadlines_file_links_instructions",
      "threadlines_guide_instructions",
      "threadlines_pages_instructions",
      "threadlines_progress_instructions",
      "threadlines_schedules_instructions",
      "threadlines_worktree_instructions",
    ]);
    assert.ok(
      context.threadlines_schedules_instructions?.value.includes(
        "`mcp__threadlines_room__schedule_create`",
      ),
    );
    // Codex before 0.174 keeps 1,000 tokens of an entry, counted as 4 bytes each.
    assert.deepStrictEqual(
      Object.entries(context).filter(([, entry]) => Buffer.byteLength(entry.value) > 4_000),
      [],
    );
    // The mode's own text only, so nothing arrives twice where Codex does deliver it.
    assert.equal(
      normal.collaborationMode?.settings.developer_instructions,
      CODEX_DEFAULT_MODE_DEVELOPER_INSTRUCTIONS,
    );
    assert.deepStrictEqual(Object.keys(paramsFor({ lockdown: true }).additionalContext ?? {}), [
      "threadlines_file_links_instructions",
    ]);
  });

  it("forwards explicit null serviceTier so Codex clears a sticky fast tier", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "full-access",
        prompt: "Back to standard speed",
        serviceTier: null,
      }),
    );

    assert.equal(params.serviceTier, null);
  });

  it("omits collaboration mode when interaction mode is absent", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "approval-required",
        prompt: "Review",
      }),
    );

    assert.deepStrictEqual(params, {
      additionalContext: ownContext,
      threadId: "provider-thread-1",
      approvalPolicy: "untrusted",
      approvalsReviewer: "user",
      sandboxPolicy: {
        type: "readOnly",
      },
      input: [
        {
          type: "text",
          text: "Review",
        },
      ],
    });
  });

  it("routes approvals to the auto reviewer in auto runtime mode", () => {
    const params = Effect.runSync(
      buildTurnStartParams({
        threadId: "provider-thread-1",
        runtimeMode: "auto",
        prompt: "Ship it",
      }),
    );

    assert.deepStrictEqual(params, {
      additionalContext: ownContext,
      threadId: "provider-thread-1",
      approvalPolicy: "on-request",
      approvalsReviewer: "auto_review",
      sandboxPolicy: {
        type: "workspaceWrite",
      },
      input: [
        {
          type: "text",
          text: "Ship it",
        },
      ],
    });
  });
});

describe("shouldAcceptCodexNotificationForSession", () => {
  it("drops notifications for a different provider thread after the session is bound", () => {
    assert.equal(
      shouldAcceptCodexNotificationForSession({
        currentProviderThreadId: "provider-thread-1",
        notificationThreadId: "provider-thread-2",
      }),
      false,
    );
  });

  it("accepts notifications for the current provider thread and known child threads", () => {
    assert.equal(
      shouldAcceptCodexNotificationForSession({
        currentProviderThreadId: "provider-thread-1",
        notificationThreadId: "provider-thread-1",
      }),
      true,
    );
    assert.equal(
      shouldAcceptCodexNotificationForSession({
        currentProviderThreadId: "provider-thread-1",
        notificationThreadId: "provider-thread-child",
        isKnownChildThread: true,
      }),
      true,
    );
  });

  it("drops a child conversation's own turn state, including its turn diff", () => {
    // A child's turn diff covers only its own edits. Mapped onto the parent
    // turn it would replace the parent's cumulative diff with a subset, so the
    // child's file work has to reach the parent as items instead.
    assert.equal(shouldSuppressChildConversationNotification("turn/diff/updated"), true);
    assert.equal(shouldSuppressChildConversationNotification("turn/started"), true);
    assert.equal(shouldSuppressChildConversationNotification("item/completed"), false);
  });

  it("accepts unscoped notifications and notifications before the provider thread is known", () => {
    assert.equal(
      shouldAcceptCodexNotificationForSession({
        currentProviderThreadId: undefined,
        notificationThreadId: "provider-thread-1",
      }),
      true,
    );
    assert.equal(
      shouldAcceptCodexNotificationForSession({
        currentProviderThreadId: "provider-thread-1",
        notificationThreadId: undefined,
      }),
      true,
    );
  });
});

describe("collab child thread metadata", () => {
  it("seeds child-turn routing from native subagent activity", () => {
    const notification = {
      method: "item/completed",
      params: {
        threadId: "parent-thread",
        turnId: "turn-1",
        completedAtMs: 10,
        item: {
          id: "subagent-activity-1",
          type: "subAgentActivity",
          kind: "started",
          agentPath: "/root/implement_pull_server",
          agentThreadId: "child-thread-1",
        },
      },
    } as unknown as CodexServerNotification;

    assert.deepStrictEqual(readCollabReceiverThreadIds(notification), ["child-thread-1"]);

    const childTurns = new Map<string, TurnId>();
    rememberCollabReceiverTurns(childTurns, notification, TurnId.make("turn-1"));
    assert.equal(childTurns.get("child-thread-1"), "turn-1");
  });

  it("does not poison the root route when a child reports activity back to it", () => {
    const notification = {
      method: "item/completed",
      params: {
        threadId: "child-thread-1",
        turnId: "child-turn-1",
        completedAtMs: 10,
        item: {
          id: "subagent-activity-root",
          type: "subAgentActivity",
          kind: "interacted",
          agentPath: "/root",
          agentThreadId: "root-thread",
        },
      },
    } as unknown as CodexServerNotification;
    const childTurns = new Map<string, TurnId>([["child-thread-1", TurnId.make("root-turn")]]);

    rememberCollabReceiverTurns(childTurns, notification, TurnId.make("root-turn"), "root-thread");

    assert.equal(childTurns.has("root-thread"), false);
    // Root identity remains authoritative even if an earlier buggy event had
    // already inserted a poisoned entry.
    childTurns.set("root-thread", TurnId.make("child-turn-1"));
    assert.equal(
      readCollabParentTurnId({
        collabReceiverTurns: childTurns,
        providerConversationId: "root-thread",
        rootThreadId: "root-thread",
      }),
      undefined,
    );
  });

  it("routes nested child receivers to the top-level parent turn", () => {
    const notification = {
      method: "item/completed",
      params: {
        threadId: "child-thread-1",
        turnId: "child-turn-1",
        completedAtMs: 10,
        item: {
          id: "subagent-activity-grandchild",
          type: "subAgentActivity",
          kind: "started",
          agentPath: "/root/child/grandchild",
          agentThreadId: "grandchild-thread-1",
        },
      },
    } as unknown as CodexServerNotification;
    const rootTurnId = TurnId.make("root-turn");
    const childTurns = new Map<string, TurnId>([["child-thread-1", rootTurnId]]);
    const parentTurnId = readCollabParentTurnId({
      collabReceiverTurns: childTurns,
      providerConversationId: "child-thread-1",
      rootThreadId: "root-thread",
    });

    rememberCollabReceiverTurns(childTurns, notification, parentTurnId, "root-thread");

    assert.equal(childTurns.get("grandchild-thread-1"), rootTurnId);
  });

  it("routes a child from thread/started before its parent item arrives", () => {
    const childTurns = new Map<string, TurnId>();
    const notification = {
      method: "thread/started",
      params: {
        thread: {
          id: "child-thread-1",
          parentThreadId: "root-thread",
          source: "appServer",
        },
      },
    } as unknown as CodexServerNotification;

    rememberCollabThreadStartTurn(childTurns, notification, {
      rootThreadId: "root-thread",
      activeRootTurnId: TurnId.make("root-turn"),
    });

    assert.equal(childTurns.get("child-thread-1"), "root-turn");
  });

  it("routes nested thread starts through their known parent", () => {
    const childTurns = new Map<string, TurnId>([["child-thread-1", TurnId.make("root-turn")]]);
    const notification = {
      method: "thread/started",
      params: {
        thread: {
          id: "grandchild-thread-1",
          source: {
            subAgent: {
              thread_spawn: {
                depth: 2,
                parent_thread_id: "child-thread-1",
              },
            },
          },
        },
      },
    } as unknown as CodexServerNotification;

    rememberCollabThreadStartTurn(childTurns, notification, {
      rootThreadId: "root-thread",
      activeRootTurnId: TurnId.make("newer-root-turn"),
    });

    assert.equal(childTurns.get("grandchild-thread-1"), "root-turn");
  });

  it("reads the runtime nickname and role from child thread starts", () => {
    const notification = {
      method: "thread/started",
      params: {
        thread: {
          id: "child-thread-1",
          agentNickname: " Euclid ",
          agentRole: " helper ",
          source: {
            subAgent: {
              thread_spawn: {
                agent_nickname: "Fallback",
                agent_role: "fallback-role",
                agent_path: "/root/inspect_runtime",
                depth: 1,
                parent_thread_id: "parent-thread",
              },
            },
          },
        },
      },
    } as unknown as CodexServerNotification;

    assert.deepStrictEqual(readCollabChildThreadMetadata(notification), {
      threadId: "child-thread-1",
      metadata: {
        agentNickname: "Euclid",
        agentRole: "helper",
        agentPath: "/root/inspect_runtime",
        parentAgentThreadId: "parent-thread",
        depth: 1,
      },
    });

    const enriched = enrichCollabAgentToolPayload(
      notification,
      new Map([
        [
          "child-thread-1",
          {
            agentNickname: "Euclid",
            agentRole: "helper",
            agentPath: "/root/inspect_runtime",
            parentAgentThreadId: "parent-thread",
            depth: 1,
          },
        ],
      ]),
      true,
    ) as { readonly subagentMetadata: Record<string, unknown> };
    assert.deepStrictEqual(enriched.subagentMetadata, {
      agentThreadId: "child-thread-1",
      agentNickname: "Euclid",
      agentRole: "helper",
      agentPath: "/root/inspect_runtime",
      parentAgentThreadId: "parent-thread",
      depth: 1,
    });
  });

  it("attaches child thread metadata to collab agent tool lifecycle payloads", () => {
    const notification = {
      method: "item/completed",
      params: {
        threadId: "parent-thread",
        turnId: "turn-1",
        completedAtMs: 10,
        item: {
          id: "call-close",
          type: "collabAgentToolCall",
          tool: "closeAgent",
          status: "completed",
          receiverThreadIds: ["child-thread-1"],
          senderThreadId: "parent-thread",
          agentsStates: {
            "child-thread-1": {
              status: "completed",
              message: "Done",
            },
          },
        },
      },
    } as unknown as CodexServerNotification;

    const payload = enrichCollabAgentToolPayload(
      notification,
      new Map([
        [
          "child-thread-1",
          {
            agentNickname: "Euclid",
            agentRole: "helper",
          },
        ],
      ]),
    ) as {
      readonly item: {
        readonly agentNickname?: string;
        readonly agentRole?: string;
      };
    };

    assert.equal(payload.item.agentNickname, "Euclid");
    assert.equal(payload.item.agentRole, "helper");
  });

  it("attaches remembered identity to native subagent activity", () => {
    const notification = {
      method: "item/completed",
      params: {
        threadId: "parent-thread",
        turnId: "turn-1",
        completedAtMs: 10,
        item: {
          id: "call-spawn",
          type: "subAgentActivity",
          kind: "started",
          agentPath: "/root/inspect_runtime",
          agentThreadId: "child-thread-1",
        },
      },
    } as unknown as CodexServerNotification;

    const payload = enrichCollabAgentToolPayload(
      notification,
      new Map([
        [
          "child-thread-1",
          {
            agentNickname: "Euclid",
            agentRole: "helper",
            parentAgentThreadId: "parent-thread",
          },
        ],
      ]),
    ) as { readonly item: Record<string, unknown> };

    assert.deepStrictEqual(payload.item, {
      id: "call-spawn",
      type: "subAgentActivity",
      kind: "started",
      agentPath: "/root/inspect_runtime",
      agentThreadId: "child-thread-1",
      agentNickname: "Euclid",
      agentRole: "helper",
      parentAgentThreadId: "parent-thread",
    });
  });

  it("marks effective settings as child-scoped before adapter mapping", () => {
    const notification = {
      method: "thread/settings/updated",
      params: {
        threadId: "child-thread-1",
        threadSettings: {
          model: "gpt-5.6-sol",
          effort: "high",
        },
      },
    } as unknown as CodexServerNotification;

    assert.deepStrictEqual(
      enrichCollabAgentToolPayload(
        notification,
        new Map([
          [
            "child-thread-1",
            {
              agentPath: "/root/inspect_runtime",
              parentAgentThreadId: "parent-thread",
            },
          ],
        ]),
        true,
      ),
      {
        threadId: "child-thread-1",
        threadSettings: {
          model: "gpt-5.6-sol",
          effort: "high",
        },
        subagentMetadata: {
          agentThreadId: "child-thread-1",
          agentPath: "/root/inspect_runtime",
          parentAgentThreadId: "parent-thread",
        },
      },
    );
  });
});

describe("buildPermissionsApprovalResponse", () => {
  const payload = {
    cwd: "/tmp/project",
    itemId: "item-permissions-1",
    permissions: {
      network: {
        enabled: true,
      },
      fileSystem: {
        write: ["/tmp/project"],
      },
    },
    reason: "Need network and write access",
    startedAtMs: 1_800_000_000_000,
    threadId: "provider-thread-1",
    turnId: "turn-1",
  };

  it("grants requested permissions for the current turn when accepted", () => {
    assert.deepStrictEqual(buildPermissionsApprovalResponse(payload, "accept"), {
      permissions: payload.permissions,
      scope: "turn",
    });
  });

  it("grants requested permissions for the session when accepted for session", () => {
    assert.deepStrictEqual(buildPermissionsApprovalResponse(payload, "acceptForSession"), {
      permissions: payload.permissions,
      scope: "session",
    });
  });

  it("returns no extra permissions when declined", () => {
    assert.deepStrictEqual(buildPermissionsApprovalResponse(payload, "decline"), {
      permissions: {},
    });
  });
});

describe("isRecoverableThreadResumeError", () => {
  it("never replaces a conversation owned by another writer", () => {
    assert.equal(
      isRecoverableThreadResumeError(new Error("thread abc already has an active writer")),
      false,
    );
    assert.equal(
      isRecoverableThreadResumeError(
        new Error("thread abc already has an active writer; local handle not found"),
      ),
      false,
    );
  });
  it("matches missing thread errors", () => {
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Thread does not exist",
        }),
      ),
      true,
    );
  });

  it("matches missing rollout errors", () => {
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "no rollout found for thread id 019f68c4-2fe3-7bc2-93cd-4c367548d975",
        }),
      ),
      true,
    );
  });

  it("ignores non-recoverable resume errors", () => {
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Permission denied",
        }),
      ),
      false,
    );
  });

  it("ignores unrelated missing-resource errors that do not mention threads", () => {
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Config file not found",
        }),
      ),
      false,
    );
    assert.equal(
      isRecoverableThreadResumeError(
        new CodexErrors.CodexAppServerRequestError({
          code: -32603,
          errorMessage: "Model does not exist",
        }),
      ),
      false,
    );
  });
});

describe("classifyCodexStderrLine", () => {
  it("filters benign Codex startup stderr noise", () => {
    const mcpWorkerClosedWarning =
      "2026-05-27T03:14:38.810814Z ERROR mcp-transport-worker: worker quit with fatal: Transport channel closed, when attempting to receive initialized notification";
    const currentMcpWorkerClosedWarning =
      '2026-05-29T05:34:54.565773Z ERROR mcp::transport::worker: worker quit with fatal: Transport channel closed, when Auth(TokenRefreshFailed("Failed to parse server response"))';
    const rmcpWorkerClosedWarning =
      '2026-06-01T18:44:20.841238Z ERROR rmcp::transport::worker: worker quit with fatal: Transport channel closed, when AuthRequired(AuthRequiredError { www_authenticate_header: "Bearer error=\\"invalid_request\\"", error_description=\\"No access token was provided in this request\\"" })';

    assert.equal(classifyCodexStderrLine(mcpWorkerClosedWarning), null);
    assert.equal(classifyCodexStderrLine(currentMcpWorkerClosedWarning), null);
    assert.equal(classifyCodexStderrLine(rmcpWorkerClosedWarning), null);
  });

  it("hides model refresh network errors only with a readable, populated model cache", async () => {
    const prefix =
      "2026-05-27T03:14:34.196768Z ERROR codex_models_manager::manager: failed to refresh available models: ";
    const cached = Effect.succeed('{"models":[{"slug":"gpt-6.3-astra"}]}');
    for (const reason of [
      "timeout while fetching models",
      "request timed out",
      "Connection failed: error sending request",
      "stream disconnected before completion: connection reset by peer",
    ]) {
      const classified = classifyCodexStderrLine(prefix + reason);
      assert.ok(classified);
      assert.equal(
        await Effect.runPromise(canIgnoreModelRefreshFailure(classified.message, cached)),
        true,
      );
      for (const cache of [
        Effect.fail("missing"),
        Effect.succeed("{"),
        Effect.succeed('{"models":[]}'),
        Effect.succeed('{"models":[{"slug":""}]}'),
      ]) {
        assert.equal(
          await Effect.runPromise(canIgnoreModelRefreshFailure(classified.message, cache)),
          false,
        );
      }
    }
    assert.equal(
      await Effect.runPromise(canIgnoreModelRefreshFailure(prefix + "401 Unauthorized", cached)),
      false,
    );
  });

  it("keeps actionable Codex stderr lines visible", () => {
    assert.deepStrictEqual(classifyCodexStderrLine("The filename or extension is too long."), {
      message: "The filename or extension is too long.",
    });
  });

  it("filters logged command failure output that is already represented as tool output", () => {
    const classifier = makeCodexStderrLineClassifier();

    assert.equal(
      classifier.classify(
        "2026-05-28T16:11:20.013735Z ERROR codex_core::tools::router: error=Exit code: 1",
      ),
      null,
    );
    assert.equal(classifier.classify("Wall time: 0.6 seconds"), null);
    assert.equal(classifier.classify("Output:"), null);
    assert.equal(
      classifier.classify(
        "Select-String : A positional parameter cannot be found that accepts argument '~/t3-env\\|provider: \\github\\'.",
      ),
      null,
    );
  });

  it("resumes stderr classification at the next Codex log line", () => {
    const classifier = makeCodexStderrLineClassifier();

    assert.equal(
      classifier.classify(
        "2026-05-28T16:11:20.013735Z ERROR codex_core::tools::router: error=Exit code: 1",
      ),
      null,
    );

    assert.deepStrictEqual(
      classifier.classify(
        "2026-05-28T16:11:21.013735Z ERROR codex_runtime::transport: provider disconnected",
      ),
      {
        message:
          "2026-05-28T16:11:21.013735Z ERROR codex_runtime::transport: provider disconnected",
      },
    );
  });

  it("keeps fatal transport stderr visible during suppressed tool output", () => {
    const classifier = makeCodexStderrLineClassifier();

    assert.equal(
      classifier.classify(
        "2026-05-28T16:11:20.013735Z ERROR codex_core::tools::router: error=Exit code: 1",
      ),
      null,
    );

    assert.deepStrictEqual(classifier.classify("failed to connect to websocket"), {
      message: "failed to connect to websocket",
    });
  });
});

describe("openCodexThread", () => {
  it("allows slow project instructions and pins manual approvals on a resume", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const opened = yield* openCodexThread({
          client: {
            request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
              method: M,
              params: CodexRpc.ClientRequestParamsByMethod[M],
            ) => {
              assert.equal(method, "thread/resume");
              assert.equal(params.approvalsReviewer, "user");
              return Effect.sleep("5 minutes").pipe(
                Effect.as(
                  makeThreadOpenResponse("resumed") as CodexRpc.ClientRequestResponsesByMethod[M],
                ),
              );
            },
          },
          threadId: ThreadId.make("thread-1"),
          runtimeMode: "auto-accept-edits",
          cwd: "/tmp/project",
          requestedModel: undefined,
          serviceTier: undefined,
          resumeThreadId: "resumed",
        }).pipe(Effect.forkChild);
        yield* TestClock.adjust("5 minutes");
        assert.equal((yield* Fiber.join(opened)).thread.id, "resumed");
      }).pipe(Effect.provide(TestClock.layer())),
    );
  });

  it("does not discard a carried session when its resume times out", async () => {
    const calls: string[] = [];
    const error = codexRequestTimeoutError("resume a Codex thread");
    const result = await Effect.runPromise(
      openCodexThread({
        client: {
          request: (method) => {
            calls.push(method);
            return Effect.fail(error);
          },
        },
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "approval-required",
        cwd: "/tmp/project",
        requestedModel: undefined,
        serviceTier: undefined,
        resumeThreadId: "carried",
        resumePath: "/tmp/session",
      }).pipe(Effect.result),
    );
    assert.equal(result._tag, "Failure");
    assert.deepStrictEqual(calls, ["thread/resume"]);
  });

  it("falls back to thread/start when resume fails recoverably", async () => {
    const calls: Array<{
      method: "thread/start" | "thread/resume" | "thread/fork";
      payload: unknown;
    }> = [];
    const started = makeThreadOpenResponse("fresh-thread");
    const client = {
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        calls.push({ method, payload });
        if (method === "thread/resume") {
          return Effect.fail(
            new CodexErrors.CodexAppServerRequestError({
              code: -32603,
              errorMessage: "thread not found",
            }),
          );
        }
        return Effect.succeed(started as CodexRpc.ClientRequestResponsesByMethod[M]);
      },
    };

    const fallbackCauses: string[] = [];
    const opened = await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: "stale-thread",
        onResumeFallback: (cause) =>
          Effect.sync(() => {
            fallbackCauses.push(cause);
          }),
      }),
    );

    assert.equal(opened.thread.id, "fresh-thread");
    assert.equal(fallbackCauses.length, 1);
    assert.match(fallbackCauses[0] ?? "", /thread not found/);
    assert.deepStrictEqual(
      calls.map((call) => call.method),
      ["thread/resume", "thread/start"],
    );
    assert.deepStrictEqual(calls[0]?.payload, {
      threadId: "stale-thread",
      excludeTurns: true,
      cwd: "/tmp/project",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      model: "gpt-5.3-codex",
    });
  });

  it("resumes a carried rollout by its path in this home", async () => {
    const payloads: unknown[] = [];
    const client = {
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        payloads.push(payload);
        return Effect.succeed(
          makeThreadOpenResponse("carried-thread") as CodexRpc.ClientRequestResponsesByMethod[M],
        );
      },
    };
    await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/moved",
        requestedModel: undefined,
        serviceTier: undefined,
        resumeThreadId: "carried-thread",
        resumePath: "/home/b/.codex/sessions/2026/07/15/rollout-x-carried-thread.jsonl",
      }),
    );
    const resumed = payloads[0] as Record<string, unknown>;
    assert.equal(resumed.threadId, "carried-thread");
    assert.equal(resumed.path, "/home/b/.codex/sessions/2026/07/15/rollout-x-carried-thread.jsonl");
    assert.equal(resumed.cwd, "/tmp/moved");
  });

  it("does not fall back to a fresh thread when native resume is required", async () => {
    const calls: string[] = [];
    const client = {
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        _payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        calls.push(method);
        if (method === "thread/resume") {
          return Effect.fail(
            new CodexErrors.CodexAppServerRequestError({
              code: -32603,
              errorMessage: "thread not found",
            }),
          );
        }
        return Effect.succeed(
          makeThreadOpenResponse("fresh-thread") as CodexRpc.ClientRequestResponsesByMethod[M],
        );
      },
    };

    await assert.rejects(
      Effect.runPromise(
        openCodexThread({
          client,
          threadId: ThreadId.make("thread-1"),
          runtimeMode: "full-access",
          cwd: "/tmp/project",
          requestedModel: "gpt-5.3-codex",
          serviceTier: undefined,
          resumeThreadId: "external-thread",
          resumeRequired: true,
        }),
      ),
      (error: unknown) =>
        isCodexAppServerRequestError(error) && error.errorMessage === "thread not found",
    );
    assert.deepStrictEqual(calls, ["thread/resume"]);
  });

  it("rejects a different conversation when native resume is required", async () => {
    const calls: string[] = [];
    await assert.rejects(
      Effect.runPromise(
        openCodexThread({
          client: {
            request: <M extends "thread/start" | "thread/resume" | "thread/fork">(method: M) => {
              calls.push(method);
              return Effect.succeed(
                makeThreadOpenResponse("different") as CodexRpc.ClientRequestResponsesByMethod[M],
              );
            },
          },
          threadId: ThreadId.make("thread-1"),
          runtimeMode: "full-access",
          cwd: "/tmp/project",
          requestedModel: undefined,
          serviceTier: undefined,
          resumeThreadId: "original",
          resumeRequired: true,
        }),
      ),
      /different conversation/,
    );
    assert.deepStrictEqual(calls, ["thread/resume"]);
  });

  it("propagates non-recoverable resume failures", async () => {
    const client = {
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        _payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        if (method === "thread/resume") {
          return Effect.fail(
            new CodexErrors.CodexAppServerRequestError({
              code: -32603,
              errorMessage: "timed out waiting for server",
            }),
          );
        }
        return Effect.succeed(
          makeThreadOpenResponse("fresh-thread") as CodexRpc.ClientRequestResponsesByMethod[M],
        );
      },
    };

    await assert.rejects(
      Effect.runPromise(
        openCodexThread({
          client,
          threadId: ThreadId.make("thread-1"),
          runtimeMode: "full-access",
          cwd: "/tmp/project",
          requestedModel: "gpt-5.3-codex",
          serviceTier: undefined,
          resumeThreadId: "stale-thread",
        }),
      ),
      (error: unknown) =>
        isCodexAppServerRequestError(error) &&
        error.errorMessage === "timed out waiting for server",
    );
  });

  it("opens via thread/fork when forkFrom is provided without a resume cursor", async () => {
    const calls: Array<{
      method: "thread/start" | "thread/resume" | "thread/fork";
      payload: unknown;
    }> = [];
    const forked = makeThreadOpenResponse("forked-thread");
    const client = {
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        calls.push({ method, payload });
        return Effect.succeed(forked as CodexRpc.ClientRequestResponsesByMethod[M]);
      },
    };

    const opened = await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: undefined,
        forkFrom: { providerThreadId: "source-thread", lastTurnId: "turn-7" },
      }),
    );

    assert.equal(opened.thread.id, "forked-thread");
    assert.deepStrictEqual(
      calls.map((call) => call.method),
      ["thread/fork"],
    );
    assert.deepStrictEqual(calls[0]?.payload, {
      threadId: "source-thread",
      excludeTurns: true,
      lastTurnId: "turn-7",
      cwd: "/tmp/project",
      threadSource: "threadlines",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
      model: "gpt-5.3-codex",
    });
  });

  it("forks before a user turn through the experimental request surface", async () => {
    const rawCalls: Array<{ method: string; payload: unknown }> = [];
    const typedCalls: string[] = [];
    const rawForked = {
      cwd: "/tmp/project",
      model: "gpt-5.3-codex",
      modelProvider: "openai",
      approvalPolicy: "never",
      approvalsReviewer: "user",
      sandbox: { type: "dangerFullAccess" },
      thread: {
        id: "forked-before-thread",
        sessionId: "session-forked-before-thread",
        source: "appServer",
        preview: "",
        cwd: "/tmp/project",
        cliVersion: "0.145.0",
        projectId: null,
        modelProvider: "openai",
        createdAt: 1_760_000_000,
        updatedAt: 1_760_000_001,
        ephemeral: false,
        status: { type: "idle" },
        turns: [],
      },
    };
    const client = {
      raw: {
        request: (method: string, payload: unknown) => {
          rawCalls.push({ method, payload });
          return Effect.succeed(rawForked);
        },
      },
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        _payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        typedCalls.push(method);
        return Effect.succeed(
          makeThreadOpenResponse("unexpected-thread") as CodexRpc.ClientRequestResponsesByMethod[M],
        );
      },
    };

    const opened = await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: undefined,
        forkFrom: {
          providerThreadId: "source-thread",
          beforeTurnId: "turn-8",
          lastTurnId: "turn-7",
        },
      }),
    );

    assert.equal(opened.thread.id, "forked-before-thread");
    assert.deepStrictEqual(typedCalls, []);
    assert.deepStrictEqual(rawCalls, [
      {
        method: "thread/fork",
        payload: {
          threadId: "source-thread",
          excludeTurns: true,
          beforeTurnId: "turn-8",
          cwd: "/tmp/project",
          threadSource: "threadlines",
          approvalPolicy: "never",
          sandbox: "danger-full-access",
          model: "gpt-5.3-codex",
        },
      },
    ]);
  });

  it("falls back to the stable inclusive boundary when beforeTurnId is rejected", async () => {
    const calls: Array<{ method: string; payload: unknown; surface: "raw" | "typed" }> = [];
    const client = {
      raw: {
        request: (method: string, payload: unknown) => {
          calls.push({ method, payload, surface: "raw" });
          return Effect.fail(CodexErrors.CodexAppServerRequestError.invalidParams());
        },
      },
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        calls.push({ method, payload, surface: "typed" });
        return Effect.succeed(
          makeThreadOpenResponse("stable-fork") as CodexRpc.ClientRequestResponsesByMethod[M],
        );
      },
    };

    const opened = await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: undefined,
        serviceTier: undefined,
        resumeThreadId: undefined,
        forkFrom: {
          providerThreadId: "source-thread",
          beforeTurnId: "turn-8",
          lastTurnId: "turn-7",
        },
      }),
    );

    assert.equal(opened.thread.id, "stable-fork");
    assert.deepStrictEqual(
      calls.map((call) => call.surface),
      ["raw", "typed"],
    );
    assert.deepStrictEqual(calls[1]?.payload, {
      threadId: "source-thread",
      excludeTurns: true,
      lastTurnId: "turn-7",
      cwd: "/tmp/project",
      threadSource: "threadlines",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
  });

  it("propagates fork failures without silently starting fresh", async () => {
    const calls: string[] = [];
    const client = {
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        _payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        calls.push(method);
        if (method === "thread/fork") {
          return Effect.fail(CodexErrors.CodexAppServerRequestError.methodNotFound("thread/fork"));
        }
        return Effect.succeed(
          makeThreadOpenResponse("fresh-thread") as CodexRpc.ClientRequestResponsesByMethod[M],
        );
      },
    };

    await assert.rejects(
      Effect.runPromise(
        openCodexThread({
          client,
          threadId: ThreadId.make("thread-1"),
          runtimeMode: "full-access",
          cwd: "/tmp/project",
          requestedModel: "gpt-5.3-codex",
          serviceTier: undefined,
          resumeThreadId: undefined,
          forkFrom: { providerThreadId: "source-thread", lastTurnId: "turn-7" },
        }),
      ),
      (error: unknown) => isCodexAppServerRequestError(error) && error.code === -32601,
    );
    assert.deepStrictEqual(calls, ["thread/fork"]);
  });

  it("prefers native resume over forkFrom", async () => {
    const calls: string[] = [];
    const client = {
      request: <M extends "thread/start" | "thread/resume" | "thread/fork">(
        method: M,
        _payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        calls.push(method);
        return Effect.succeed(
          makeThreadOpenResponse("resumed-thread") as CodexRpc.ClientRequestResponsesByMethod[M],
        );
      },
    };

    const opened = await Effect.runPromise(
      openCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        runtimeMode: "full-access",
        cwd: "/tmp/project",
        requestedModel: "gpt-5.3-codex",
        serviceTier: undefined,
        resumeThreadId: "own-thread",
        forkFrom: { providerThreadId: "source-thread", lastTurnId: "turn-7" },
      }),
    );

    assert.equal(opened.thread.id, "resumed-thread");
    assert.deepStrictEqual(calls, ["thread/resume"]);
  });
});

describe("rollbackCodexThread", () => {
  type FakeMethod =
    | "thread/read"
    | "thread/turns/list"
    | "thread/revert"
    | "thread/resume"
    | "thread/fork"
    | "thread/start";

  /** A Codex app-server with stored threads. `thread/turns/list` returns one
   *  turn per page so every read exercises paging. */
  const makeFakeCodex = (input: {
    readonly histories: Record<string, ReadonlyArray<string>>;
    /** Null: an older app-server that doesn't report a history mode. */
    readonly historyMode?: "legacy" | "paginated" | null;
    readonly sourceStatus?: "completed" | "inProgress";
    readonly forkError?: CodexErrors.CodexAppServerRequestError;
    readonly forkedReadError?: CodexErrors.CodexAppServerRequestError;
    /** A revert that fails before it changes anything. */
    readonly revertError?: CodexErrors.CodexAppServerRequestError;
    /** A revert that commits the new history, then fails (e.g. on reload). */
    readonly revertAppliesThenFails?: CodexErrors.CodexAppServerRequestError;
    /** A revert that reports success but leaves the history as it was. */
    readonly revertKeepsTurns?: boolean;
    /** Reads of the source thread after a revert was attempted fail. */
    readonly readBackError?: CodexErrors.CodexAppServerRequestError;
  }) => {
    let revertAttempted = false;
    const calls: Array<{ method: FakeMethod; payload: Record<string, unknown> }> = [];
    const histories = Object.fromEntries(
      Object.entries(input.histories).map(([threadId, turnIds]) => [threadId, [...turnIds]]),
    );
    const turnsOf = (threadId: string) =>
      (histories[threadId] ?? []).map((id) => ({
        id,
        items: [],
        status: threadId === "source-thread" ? (input.sourceStatus ?? "completed") : "completed",
      }));
    const client = {
      request: <M extends FakeMethod>(
        method: M,
        payload: CodexRpc.ClientRequestParamsByMethod[M],
      ) => {
        const params = payload as Record<string, unknown>;
        calls.push({ method, payload: params });
        const threadId = String(params.threadId ?? "");
        if (method === "thread/fork" && input.forkError !== undefined) {
          return Effect.fail(input.forkError);
        }
        if (threadId === "forked-thread" && input.forkedReadError !== undefined) {
          return Effect.fail(input.forkedReadError);
        }
        if (method === "thread/revert") {
          revertAttempted = true;
          if (input.revertError !== undefined) {
            return Effect.fail(input.revertError);
          }
          const kept = histories[threadId] ?? [];
          if (!input.revertKeepsTurns) {
            histories[threadId] = kept.slice(0, kept.indexOf(String(params.beforeTurnId)));
          }
          if (input.revertAppliesThenFails !== undefined) {
            return Effect.fail(input.revertAppliesThenFails);
          }
        }
        if (
          revertAttempted &&
          threadId === "source-thread" &&
          input.readBackError !== undefined &&
          (method === "thread/read" || method === "thread/turns/list")
        ) {
          return Effect.fail(input.readBackError);
        }
        // Like Codex, a fork can only cut at a turn the source still has.
        const boundary = params.beforeTurnId ?? params.lastTurnId;
        if (
          method === "thread/fork" &&
          boundary !== undefined &&
          !(histories["source-thread"] ?? []).includes(String(boundary))
        ) {
          return Effect.fail(
            CodexErrors.CodexAppServerRequestError.invalidRequest(
              `'${String(boundary)}' was not found in the source thread`,
            ),
          );
        }
        const turns = turnsOf(threadId);
        const response =
          method === "thread/fork"
            ? makeThreadOpenResponse("forked-thread")
            : method === "thread/resume"
              ? makeThreadOpenResponse(threadId)
              : method === "thread/start"
                ? makeThreadOpenResponse("fresh-thread")
                : method === "thread/turns/list"
                  ? (() => {
                      const index = Number(params.cursor ?? 0);
                      return {
                        data: turns.slice(index, index + 1),
                        nextCursor: index + 1 < turns.length ? String(index + 1) : null,
                      };
                    })()
                  : {
                      thread: {
                        id: threadId,
                        ...(input.historyMode === null
                          ? {}
                          : { historyMode: input.historyMode ?? "paginated" }),
                        turns: params.includeTurns === true ? turns : [],
                      },
                    };
        return Effect.succeed(response as unknown as CodexRpc.ClientRequestResponsesByMethod[M]);
      },
    };
    return { client, calls };
  };

  const rollback = (client: ReturnType<typeof makeFakeCodex>["client"], numTurns: number) =>
    Effect.runPromise(
      rollbackCodexThread({
        client,
        threadId: ThreadId.make("thread-1"),
        providerThreadId: "source-thread",
        numTurns,
        cwd: "/tmp/project",
        runtimeMode: "full-access",
        model: undefined,
        serviceTier: undefined,
      }).pipe(Effect.result),
    );
  const forkPayload = (calls: ReturnType<typeof makeFakeCodex>["calls"]) =>
    calls.find((call) => call.method === "thread/fork")?.payload;

  it("reverts a paginated thread in place instead of leaving a forked copy", async () => {
    for (const [numTurns, survivors] of [
      [1, ["turn-1", "turn-2"]],
      [3, []],
    ] as const) {
      const { client, calls } = makeFakeCodex({
        histories: { "source-thread": ["turn-1", "turn-2", "turn-3"] },
      });

      const result = await rollback(client, numTurns);

      assert.equal(
        result._tag === "Success" && result.success.replacementProviderThreadId,
        undefined,
      );
      assert.deepStrictEqual(
        result._tag === "Success" && result.success.snapshot.turns.map((turn) => turn.id),
        survivors,
      );
      assert.deepStrictEqual(calls.find((call) => call.method === "thread/revert")?.payload, {
        threadId: "source-thread",
        beforeTurnId: numTurns === 1 ? "turn-3" : "turn-1",
      });
      assert.equal(
        calls.some((call) => call.method === "thread/fork" || call.method === "thread/start"),
        false,
      );
    }
  });

  it("falls back to a fork when the revert fails or keeps the undone turns", async () => {
    for (const failure of [
      { revertError: CodexErrors.CodexAppServerRequestError.internalError("failed to shut down") },
      { revertKeepsTurns: true },
    ]) {
      const { client } = makeFakeCodex({
        ...failure,
        histories: { "source-thread": ["turn-1", "turn-2"], "forked-thread": ["turn-1"] },
      });

      const result = await rollback(client, 1);

      assert.equal(
        result._tag === "Success" && result.success.replacementProviderThreadId,
        "forked-thread",
      );
    }
  });

  it("keeps a revert Codex applied, even when its answer is an error or its read-back fails", async () => {
    const appliedThenFailed = makeFakeCodex({
      histories: { "source-thread": ["turn-1", "turn-2"] },
      revertAppliesThenFails:
        CodexErrors.CodexAppServerRequestError.internalError("failed to reload thread"),
    });
    const undoAll = await rollback(appliedThenFailed.client, 2);
    assert.equal(
      undoAll._tag === "Success" && undoAll.success.replacementProviderThreadId,
      undefined,
    );
    assert.deepStrictEqual(undoAll._tag === "Success" && undoAll.success.snapshot.turns, []);

    const unreadable = makeFakeCodex({
      histories: { "source-thread": ["turn-1", "turn-2", "turn-3"] },
      readBackError: CodexErrors.CodexAppServerRequestError.internalError("read failed"),
    });
    const partial = await rollback(unreadable.client, 1);
    assert.deepStrictEqual(
      partial._tag === "Success" && partial.success.snapshot.turns.map((turn) => turn.id),
      ["turn-1", "turn-2"],
    );

    for (const { calls } of [appliedThenFailed, unreadable]) {
      assert.equal(
        calls.some((call) => call.method === "thread/fork" || call.method === "thread/start"),
        false,
      );
    }
    // The failed reload left the thread unloaded, so it is loaded again.
    assert.deepStrictEqual(
      appliedThenFailed.calls
        .filter((call) => call.method === "thread/resume")
        .map((call) => [call.payload.threadId, call.payload.excludeTurns]),
      [["source-thread", true]],
    );
    assert.equal(
      unreadable.calls.some((call) => call.method === "thread/resume"),
      false,
    );
  });

  it("refuses to guess when a revert timed out or can't be read back", async () => {
    for (const failure of [
      { revertError: codexRequestTimeoutError("revert a Codex thread") },
      {
        revertError: CodexErrors.CodexAppServerRequestError.internalError("failed to shut down"),
        readBackError: CodexErrors.CodexAppServerRequestError.internalError("read failed"),
      },
    ]) {
      const { client, calls } = makeFakeCodex({
        ...failure,
        histories: { "source-thread": ["turn-1", "turn-2"], "forked-thread": ["turn-1"] },
      });

      const result = await rollback(client, 1);

      assert.equal(result._tag, "Failure");
      assert.equal(
        calls.some((call) => call.method === "thread/fork" || call.method === "thread/start"),
        false,
      );
    }
  });

  it("undoes every turn of a legacy thread by forking before the first turn", async () => {
    const { client, calls } = makeFakeCodex({
      historyMode: "legacy",
      histories: { "source-thread": ["turn-1", "turn-2"], "forked-thread": [] },
    });

    const result = await rollback(client, 2);

    assert.equal(
      result._tag === "Success" && result.success.replacementProviderThreadId,
      "forked-thread",
    );
    assert.deepStrictEqual(forkPayload(calls), {
      threadId: "source-thread",
      excludeTurns: true,
      beforeTurnId: "turn-1",
      deferGoalContinuation: true,
      cwd: "/tmp/project",
      threadSource: "threadlines",
      approvalPolicy: "never",
      sandbox: "danger-full-access",
    });
  });

  it("keeps earlier turns of a legacy thread by forking through the last surviving turn", async () => {
    const { client, calls } = makeFakeCodex({
      historyMode: "legacy",
      histories: {
        "source-thread": ["turn-1", "turn-2", "turn-3"],
        "forked-thread": ["turn-1", "turn-2"],
      },
    });

    const result = await rollback(client, 1);

    assert.deepStrictEqual(
      result._tag === "Success" && result.success.snapshot.turns.map((turn) => turn.id),
      ["turn-1", "turn-2"],
    );
    assert.equal(forkPayload(calls)?.lastTurnId, "turn-2");
    assert.equal(forkPayload(calls)?.beforeTurnId, undefined);
  });

  it("never asks Codex for the deprecated full history of a paginated thread", async () => {
    const paginated = makeFakeCodex({
      histories: { "source-thread": ["turn-1", "turn-2", "turn-3"], "forked-thread": ["turn-1"] },
    });
    await rollback(paginated.client, 2);
    assert.equal(
      paginated.calls.some((call) => call.payload.includeTurns === true),
      false,
    );
    assert.deepStrictEqual(
      paginated.calls
        .filter((call) => call.method === "thread/turns/list")
        .map((call) => [call.payload.threadId, call.payload.sortDirection, call.payload.itemsView]),
      [
        ["source-thread", "asc", "notLoaded"],
        ["source-thread", "asc", "notLoaded"],
        ["source-thread", "asc", "notLoaded"],
        ["source-thread", "asc", "full"],
      ],
    );

    for (const historyMode of ["legacy", null] as const) {
      const legacy = makeFakeCodex({
        historyMode,
        histories: { "source-thread": ["turn-1", "turn-2", "turn-3"], "forked-thread": ["turn-1"] },
      });
      const result = await rollback(legacy.client, 2);
      assert.equal(
        legacy.calls.some((call) => call.method === "thread/turns/list"),
        false,
      );
      assert.deepStrictEqual(
        result._tag === "Success" && result.success.snapshot.turns.map((turn) => turn.id),
        ["turn-1"],
      );
    }
  });

  it("starts a fresh thread when every turn is undone and Codex can't cut before the first", async () => {
    // Legacy rollouts with generated turn ids have no boundary to cut at.
    const { client, calls } = makeFakeCodex({
      historyMode: "legacy",
      histories: { "source-thread": ["turn-1", "turn-2"] },
      forkError: CodexErrors.CodexAppServerRequestError.invalidRequest(
        "beforeTurnId 'turn-1' is not a persisted canonical turn in the source thread",
      ),
    });

    const result = await rollback(client, 2);

    assert.equal(
      result._tag === "Success" && result.success.replacementProviderThreadId,
      "fresh-thread",
    );
    assert.deepStrictEqual(result._tag === "Success" && result.success.snapshot.turns, []);
    assert.equal(calls.at(-1)?.method, "thread/start");
  });

  it("never adopts a fork that still holds the undone turns", async () => {
    // An app-server that ignores an unknown boundary copies everything.
    const histories = {
      "source-thread": ["turn-1", "turn-2"],
      "forked-thread": ["turn-1", "turn-2"],
    };

    const undoAll = await rollback(makeFakeCodex({ historyMode: "legacy", histories }).client, 2);
    assert.equal(
      undoAll._tag === "Success" && undoAll.success.replacementProviderThreadId,
      "fresh-thread",
    );

    const partial = await rollback(makeFakeCodex({ historyMode: "legacy", histories }).client, 1);
    assert.equal(partial._tag, "Failure");
  });

  it("surfaces a failed read of the fork instead of starting fresh", async () => {
    const { client, calls } = makeFakeCodex({
      historyMode: "legacy",
      histories: { "source-thread": ["turn-1", "turn-2"] },
      forkedReadError: CodexErrors.CodexAppServerRequestError.invalidRequest("thread not loaded"),
    });

    const result = await rollback(client, 2);

    assert.equal(result._tag, "Failure");
    assert.equal(
      calls.some((call) => call.method === "thread/start"),
      false,
    );
  });

  it("refuses to revert while a turn is still running", async () => {
    const { client, calls } = makeFakeCodex({
      histories: { "source-thread": ["turn-1", "turn-2"] },
      sourceStatus: "inProgress",
    });

    const result = await rollback(client, 1);

    assert.equal(result._tag, "Failure");
    assert.equal(
      calls.some((call) => call.method === "thread/fork"),
      false,
    );
  });
});

describe("isNativeThreadForkUnsupportedError", () => {
  it("classifies method-not-found and invalid-params as unsupported", () => {
    assert.equal(
      isNativeThreadForkUnsupportedError(
        CodexErrors.CodexAppServerRequestError.methodNotFound("thread/fork"),
      ),
      true,
    );
    assert.equal(
      isNativeThreadForkUnsupportedError(
        CodexErrors.CodexAppServerRequestError.invalidParams("unknown field `lastTurnId`"),
      ),
      true,
    );
    assert.equal(
      isNativeThreadForkUnsupportedError(
        CodexErrors.CodexAppServerRequestError.internalError("boom"),
      ),
      false,
    );
    assert.equal(isNativeThreadForkUnsupportedError(new Error("boom")), false);
  });
});

const MOCK_CODEX_PEER = fileURLToPath(
  new URL(
    "../../../../../packages/effect-codex-app-server/test/fixtures/codex-app-server-mock-peer.ts",
    import.meta.url,
  ),
);

describe("Codex room tools", () => {
  /** Start a runtime against the mock peer, keeping the command Codex was spawned with. */
  const spawnRuntime = (
    options: Omit<Parameters<typeof makeCodexSessionRuntime>[0], "binaryPath" | "cwd">,
  ) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      let spawned: ChildProcess.StandardCommand | undefined;
      const runtime = yield* makeCodexSessionRuntime({
        ...options,
        binaryPath: process.execPath,
        cwd: process.cwd(),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
          ...spawner,
          spawn: (command) => {
            spawned = command as ChildProcess.StandardCommand;
            return spawner.spawn(ChildProcess.make(process.execPath, [MOCK_CODEX_PEER]));
          },
        }),
      );
      const tokenValue = spawned?.options.env?.[CODEX_BROWSER_TOKEN_ENV_VAR];
      const token = typeof tokenValue === "string" ? tokenValue : "";
      return { runtime, args: (spawned?.args ?? []).map(String), token };
    });

  it("looks up audio on later catalog pages and follows the last turn's model for steers", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { runtime } = yield* spawnRuntime({
          threadId: ThreadId.make("audio-thread"),
          serverPort: 0,
          runtimeMode: "approval-required",
        });
        yield* runtime.start();
        assert.equal(yield* runtime.supportsAudio(), false);
        assert.equal(yield* runtime.supportsAudio("gpt-6.3-astra"), true);
        assert.equal(yield* runtime.supportsAudio("custom-model"), false);
        yield* runtime.sendTurn({ input: "Listen", model: "gpt-6.3-astra" });
        assert.equal(yield* runtime.supportsAudio(), true);
        yield* runtime.close;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    );
  });

  it("a conversation it couldn't reopen starts fresh and says so, so the thread is given its history", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { runtime } = yield* spawnRuntime({
          threadId: ThreadId.make("resume-gone-thread"),
          serverPort: 0,
          runtimeMode: "full-access",
          resumeCursor: { threadId: "019f6910-960c-7d83-87f7-074ab55a95fb" },
        });
        const session = yield* runtime.start();
        assert.equal(session.resumeFailed, true);
        assert.equal((yield* runtime.getSession).resumeFailed, true);
        yield* runtime.close;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    );
  });

  it("a rollout carried from another computer that Codex can't read starts fresh and says so", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { runtime } = yield* spawnRuntime({
          threadId: ThreadId.make("resume-carried-thread"),
          serverPort: 0,
          runtimeMode: "full-access",
          resumeCursor: {
            threadId: "019f6910-960c-7d83-87f7-074ab55a95fb",
            rolloutPath: "/home/sessions/2026/07/15/rollout-x.jsonl",
          },
        });
        const session = yield* runtime.start();
        assert.equal(session.resumeFailed, true);
        yield* runtime.close;
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    );
  });

  it("attaches the room endpoint on the runtime's own credential, which ends with it", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { runtime, args, token } = yield* spawnRuntime({
          threadId: ThreadId.make("room-thread"),
          serverPort: 4321,
          runtimeMode: "full-access",
          roomTools: true,
        });
        assert.ok(args.includes("mcp_servers.threadlines_room.url=http://127.0.0.1:4321/mcp/room"));
        // Codex outwaits the room's own deadline, so the deadline answers first.
        const toolTimeout = args.find((arg) =>
          arg.startsWith("mcp_servers.threadlines_room.tool_timeout_sec="),
        );
        assert.ok(Number(toolTimeout?.split("=")[1]) > Duration.toSeconds(ROOM_REQUEST_DEADLINE));
        assert.ok(
          args.includes('mcp_servers.threadlines_room.default_tools_approval_mode="approve"'),
        );
        const scope = yield* mcpSessionRegistry.resolve(token);
        assert.equal(scope?.browser, true);
        assert.equal(scope?.roomTools.size, ROOM_TOOL_NAMES.length);

        yield* runtime.start();
        assert.equal((yield* runtime.getSession).roomTools, true);

        yield* runtime.close;
        assert.equal(yield* mcpSessionRegistry.resolve(token), null);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    );
  });

  it("gives an independent review only room_diff, no browser and no project docs", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const key = sideSessionKey(
          ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a01"),
          SideTurnId.make("b2c4d6e8-1a3b-4c5d-8e9f-0a1b2c3d4e5f"),
          null,
        );
        const { runtime, args, token } = yield* spawnRuntime({
          threadId: key,
          serverPort: 4321,
          runtimeMode: "full-access",
          roomTools: true,
          lockdown: {
            kind: "review",
            signIn: () => Effect.succeed({ kind: "apiKey", apiKey: "sk-test" }),
          },
        });
        assert.ok(args.includes("project_doc_max_bytes=0"));
        assert.ok(args.includes('mcp_servers.threadlines_room.enabled_tools=["room_diff"]'));
        assert.ok(args.every((arg) => !arg.includes("threadlines_browser")));
        const scope = yield* mcpSessionRegistry.resolve(token);
        assert.equal(scope?.browser, false);
        assert.deepEqual([...(scope?.roomTools ?? [])], ["room_diff"]);

        yield* runtime.close;
        assert.equal(yield* mcpSessionRegistry.resolve(token), null);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    );
  });
});

describe("Codex project brief", () => {
  /**
   * A peer that answers what a session start asks, logs each request to
   * PEER_LOG, and answers `config/read` as PEER_CONFIG says ("own": the user
   * has their own developer instructions, "none": none, "fail": an error).
   */
  const PEER = `
const fs = require("node:fs");
const write = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const opened = (id) => ({
  approvalPolicy: "never",
  approvalsReviewer: "user",
  cwd: process.cwd(),
  model: "gpt-5.6-sol",
  modelProvider: "openai",
  sandbox: { type: "dangerFullAccess" },
  thread: {
    cliVersion: "0.155.0", createdAt: 0, cwd: process.cwd(), ephemeral: true, id,
    modelProvider: "openai", preview: "", projectId: null, sessionId: "session-1",
    source: "cli", status: { type: "idle" }, turns: [], updatedAt: 0,
  },
});
let rest = "";
let goal = null;
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  rest += chunk;
  const lines = rest.split("\\n");
  rest = lines.pop() ?? "";
  for (const line of lines) {
    if (line.trim().length === 0) continue;
    const { id, method, params } = JSON.parse(line);
    if (typeof method !== "string" || id === undefined) continue;
    fs.appendFileSync(process.env.PEER_LOG, JSON.stringify({ method, params }) + "\\n");
    if (method === "initialize") {
      write({ id, result: { userAgent: "peer", codexHome: process.cwd(), platformFamily: process.platform === "win32" ? "windows" : "unix", platformOs: process.platform === "darwin" ? "macos" : process.platform } });
    } else if (method === "config/read") {
      if (process.env.PEER_CONFIG === "fail") write({ id, error: { code: -32603, message: "config.toml is invalid" } });
      else write({ id, result: { config: process.env.PEER_CONFIG === "own" ? { developer_instructions: "Answer in French." } : {}, origins: {} } });
    } else if (method === "thread/start") {
      write({ id, result: opened("thread-new") });
    } else if (method === "thread/resume") {
      if (params.threadId === "missing-conversation") write({ id, error: { code: -32603, message: "thread not found" } });
      else write({ id, result: opened(params.threadId) });
    } else if (method === "thread/fork") {
      write({ id, result: opened("thread-forked") });
    } else if (method === "thread/inject_items") {
      write({ id, result: {} });
    } else if (method === "model/list" && process.env.PEER_SETTINGS === "no-models") {
      write({ id, error: { code: -32603, message: "models are unavailable" } });
    } else if (method === "model/list") {
      const model = (id, defaultReasoningEffort) => ({ id, model: id, displayName: id, description: "", hidden: false, isDefault: false, defaultReasoningEffort, supportedReasoningEfforts: [] });
      write({ id, result: { data: [model("gpt-6.3-astra", "medium"), model("gpt-6.2-sol", "low")] } });
    } else if (method === "thread/settings/update" && process.env.PEER_SETTINGS !== "unsupported") {
      if (process.env.PEER_SETTINGS === "fail") write({ id, error: { code: -32603, message: "settings are locked" } });
      else write({ id, result: {} });
    } else if (method === "thread/settings/update") {
      write({ id, error: { code: -32600, message: "Invalid request: unknown variant \`thread/settings/update\`, expected one of \`initialize\`" } });
    } else if (method === "thread/goal/set") {
      goal = { createdAt: 0, updatedAt: 0, objective: params.objective ?? goal?.objective, status: params.status ?? goal?.status ?? "active", threadId: params.threadId, timeUsedSeconds: 0, tokenBudget: params.tokenBudget ?? null, tokensUsed: 0 };
      write({ id, result: { goal } });
    } else if (method === "thread/goal/get") {
      write({ id, result: { goal } });
    } else if (method === "turn/start") {
      write({ id, result: { turn: { id: "turn-1", items: [], status: "inProgress", error: null } } });
    } else {
      write({ id, error: { code: -32601, message: "Unhandled request: " + method } });
    }
  }
});
process.stdin.on("end", () => process.exit(0));
`;
  const BRIEF = "Use pnpm here. Never touch the generated folder.";
  type PeerSettings = "unsupported" | "fail" | "no-models";
  type PeerRequest = { readonly method: string; readonly params: Record<string, unknown> };

  /** Start a runtime against the peer; returns its session and the requests the peer got. */
  const startAgainstPeer = (
    config: "own" | "none" | "fail",
    options: Omit<Parameters<typeof makeCodexSessionRuntime>[0], "binaryPath" | "cwd">,
    warmResume?: string,
    afterStart?: {
      readonly settings?: PeerSettings;
      readonly use: (runtime: CodexSessionRuntimeShape) => Effect.Effect<unknown>;
    },
  ) =>
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const dir = mkdtempSync(path.join(os.tmpdir(), "codex-project-brief-"));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
      );
      const log = path.join(dir, "requests.jsonl");
      const runtime = yield* makeCodexSessionRuntime({
        ...options,
        binaryPath: process.execPath,
        cwd: process.cwd(),
      }).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
          ...spawner,
          spawn: () =>
            spawner.spawn(
              ChildProcess.make(process.execPath, ["-e", PEER], {
                env: {
                  ...process.env,
                  PEER_LOG: log,
                  PEER_CONFIG: config,
                  PEER_SETTINGS: afterStart?.settings ?? "",
                },
              }),
            ),
        }),
      );
      if (warmResume) yield* runtime.initializeOnly!();
      const session = yield* runtime.start(
        warmResume ? { resumeCursor: { threadId: warmResume } } : undefined,
      );
      if (afterStart) yield* afterStart.use(runtime);
      yield* runtime.close;
      const requests = readFileSync(log, "utf8")
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as PeerRequest);
      return { session, requests };
    });
  const paramsOf = (requests: ReadonlyArray<PeerRequest>, method: string) =>
    requests.find((request) => request.method === method)?.params;
  const briefHashOf = (cursor: unknown) =>
    (cursor as { readonly projectBriefHash?: string } | undefined)?.projectBriefHash;
  /** The developer messages a resume added to the thread. */
  const injectedTexts = (requests: ReadonlyArray<PeerRequest>) =>
    requests
      .filter((request) => request.method === "thread/inject_items")
      .flatMap(
        (request) =>
          request.params.items as ReadonlyArray<{
            role: string;
            content: ReadonlyArray<{ text: string }>;
          }>,
      )
      .map((item) => `${item.role}: ${item.content.map((part) => part.text).join("")}`);

  describe("goal model", () => {
    type Goal = Parameters<CodexSessionRuntimeShape["setGoal"]>[0];
    /** Sets each goal or sends a message in turn; returns how each ended, the
     *  session's model, and what the peer got. */
    const setGoals = (steps: ReadonlyArray<Goal | "message">, settings?: PeerSettings) =>
      Effect.runPromise(
        Effect.gen(function* () {
          const outcomes: string[] = [];
          let model: string | undefined;
          const { requests } = yield* startAgainstPeer(
            "none",
            { threadId: ThreadId.make("goal-model"), serverPort: 0, runtimeMode: "full-access" },
            undefined,
            {
              ...(settings !== undefined ? { settings } : {}),
              use: (runtime) =>
                Effect.gen(function* () {
                  for (const step of steps) {
                    outcomes.push(
                      yield* (
                        step === "message"
                          ? runtime.sendTurn({ input: "Hello" }).pipe(Effect.as("sent"))
                          : runtime.setGoal(step).pipe(Effect.as("set"))
                      ).pipe(Effect.catch((error) => Effect.succeed(error.message))),
                    );
                  }
                  model = (yield* runtime.getSession).model;
                }),
            },
          );
          return {
            outcomes,
            model,
            sent: requests.filter(({ method }) =>
              [
                "thread/inject_items",
                "thread/settings/update",
                "thread/goal/set",
                "turn/start",
              ].includes(method),
            ),
          };
        }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
      );
    const goal = (settings?: Goal["settings"]): Goal => ({
      objective: "Ship it",
      origin: "user",
      ...(settings !== undefined ? { settings } : {}),
    });

    it("sets the model before the goal, with its default effort when none was picked", async () => {
      const { outcomes, model, sent } = await setGoals([
        goal({ model: "gpt-6.3-astra", effort: "high", serviceTier: "fast" }),
        // A resume.
        { origin: "user", status: "active", settings: { model: "gpt-6.2-sol" } },
        goal(),
      ]);

      assert.deepEqual(outcomes, ["set", "set", "set"]);
      assert.equal(model, "gpt-6.2-sol");
      assert.deepEqual(
        sent.map(({ method }) => method),
        [
          "thread/settings/update",
          "thread/goal/set",
          "thread/settings/update",
          "thread/goal/set",
          "thread/goal/set",
        ],
      );
      const threadId = "thread-new";
      assert.deepEqual(sent[0]?.params, {
        threadId,
        model: "gpt-6.3-astra",
        effort: "high",
        serviceTier: "fast",
      });
      // The fast tier sticks to the thread until it is cleared.
      assert.deepEqual(sent[2]?.params, {
        threadId,
        model: "gpt-6.2-sol",
        effort: "low",
        serviceTier: null,
      });
    });

    it("changes nothing when a goal Codex already holds is edited", async () => {
      const { outcomes, model, sent } = await setGoals([
        goal({ model: "gpt-6.3-astra", effort: "high" }),
        { ...goal({ model: "gpt-6.2-sol" }), tokenBudget: 5000 },
      ]);

      assert.deepEqual(outcomes, ["set", "set"]);
      assert.equal(model, "gpt-6.3-astra");
      assert.deepEqual(
        sent.map(({ method }) => method),
        ["thread/settings/update", "thread/goal/set", "thread/goal/set"],
      );
    });

    it("never leaves the last model's effort in place when the default can't be read", async () => {
      const { sent } = await setGoals([goal({ model: "gpt-6.2-sol" })], "no-models");

      assert.equal(sent[0]?.params.effort, "medium");
    });

    it("sets the model last, right before the goal", async () => {
      const { sent } = await setGoals([
        { ...goal({ model: "gpt-6.3-astra", effort: "high" }), context: "You lead this chat." },
      ]);

      assert.deepEqual(
        sent.map(({ method }) => method),
        ["thread/inject_items", "thread/settings/update", "thread/goal/set"],
      );
    });

    it("forgets a fast tier the app-server refused", async () => {
      const { outcomes, sent } = await setGoals(
        [goal({ model: "gpt-6.3-astra", effort: "high", serviceTier: "fast" }), "message"],
        "unsupported",
      );

      assert.deepEqual(outcomes, ["set", "sent"]);
      assert.equal(sent.at(-1)?.method, "turn/start");
      assert.ok(!("serviceTier" in (sent.at(-1)?.params ?? {})));
    });

    it("still sets the goal on an app-server that can't change the model", async () => {
      const { outcomes, model, sent } = await setGoals(
        [goal({ model: "gpt-6.3-astra", effort: "high" })],
        "unsupported",
      );

      assert.deepEqual(outcomes, ["set"]);
      assert.equal(model, "gpt-5.6-sol");
      assert.equal(sent.at(-1)?.method, "thread/goal/set");
    });

    it("doesn't start the goal on the wrong model when the change fails", async () => {
      const { outcomes, sent } = await setGoals(
        [goal({ model: "gpt-6.3-astra", effort: "high" })],
        "fail",
      );

      assert.match(outcomes[0] ?? "", /settings are locked/);
      assert.ok(sent.every(({ method }) => method !== "thread/goal/set"));
    });
  });

  it("traces only the startup steps executed, with fixed thread open modes", async () => {
    const spans: Tracer.NativeSpan[] = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        if (options.name.startsWith("CodexSessionRuntime.")) spans.push(span);
        return span;
      },
    });
    const input = {
      threadId: ThreadId.make("startup-trace"),
      serverPort: 0,
      runtimeMode: "full-access" as const,
    };
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* startAgainstPeer("own", {
          ...input,
          projectInstructions: BRIEF,
          resumeCursor: { threadId: "thread-old" },
        });
        const phases = [
          "spawn",
          "connect",
          "initialize",
          "initialized",
          "configRead",
          "threadOpen",
          "applyProjectBrief",
        ].map((name) => "CodexSessionRuntime." + name);
        assert.deepEqual(
          spans.map((span) => span.name).filter((name) => phases.includes(name)),
          phases,
        );
        spans.length = 0;
        yield* startAgainstPeer("none", input, "missing-conversation");
        yield* startAgainstPeer("none", {
          ...input,
          forkFrom: { providerThreadId: "thread-source" },
        });
        assert.ok(
          !spans.some(
            (span) =>
              span.name === "CodexSessionRuntime.configRead" ||
              span.name === "CodexSessionRuntime.applyProjectBrief",
          ),
        );
        assert.deepEqual(
          spans
            .filter((span) => span.name === "CodexSessionRuntime.threadOpen")
            .map((span) => Object.fromEntries(span.attributes)),
          [
            { "codex.thread_open_mode": "resume", "codex.failed": true },
            { "codex.thread_open_mode": "start" },
            { "codex.thread_open_mode": "fork" },
          ],
        );
        spans.length = 0;
        yield* startAgainstPeer("fail", { ...input, projectInstructions: BRIEF });
        const failed = spans.find((span) => span.name === "CodexSessionRuntime.configRead");
        assert.ok(failed);
        const record = spanToTraceRecord(failed);
        assert.deepEqual(record.attributes, { "codex.failed": true });
        assert.ok(!JSON.stringify(record).includes("config.toml is invalid"));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.withTracer(tracer)),
    );
  });

  it("resumes an idle thread after standby initialization without opening a new one", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { requests } = yield* startAgainstPeer(
          "none",
          {
            threadId: ThreadId.make("idle-thread"),
            serverPort: 0,
            runtimeMode: "full-access",
          },
          "saved-conversation",
        );
        assert.equal(requests.filter((r) => r.method === "initialize").length, 1);
        assert.equal(paramsOf(requests, "thread/resume")?.threadId, "saved-conversation");
        assert.equal(paramsOf(requests, "thread/start"), undefined);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it("reports a failed resume on a parked process so the reactor restores history", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const { session, requests } = yield* startAgainstPeer(
          "none",
          {
            threadId: ThreadId.make("idle-fallback"),
            serverPort: 0,
            runtimeMode: "full-access",
          },
          "missing-conversation",
        );
        assert.equal(session.resumeFailed, true);
        assert.equal(requests.filter((r) => r.method === "thread/start").length, 1);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    );
  });

  it("opens a thread with the user's developer instructions, then the brief, and keeps its hash", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const started = yield* startAgainstPeer("own", {
          threadId: ThreadId.make("brief-start-thread"),
          serverPort: 0,
          runtimeMode: "full-access",
          projectInstructions: BRIEF,
        });
        assert.deepEqual(paramsOf(started.requests, "config/read"), { cwd: process.cwd() });
        assert.equal(
          paramsOf(started.requests, "thread/start")?.developerInstructions,
          `Answer in French.\n\n${BRIEF}`,
        );
        assert.deepEqual(injectedTexts(started.requests), []);
        assert.equal(briefHashOf(started.session.resumeCursor), projectBriefHash(BRIEF));

        const forked = yield* startAgainstPeer("none", {
          threadId: ThreadId.make("brief-fork-thread"),
          serverPort: 0,
          runtimeMode: "full-access",
          forkFrom: { providerThreadId: "thread-source", lastTurnId: "turn-3" },
          projectInstructions: BRIEF,
        });
        assert.equal(paramsOf(forked.requests, "thread/fork")?.developerInstructions, BRIEF);
        assert.deepEqual(injectedTexts(forked.requests), []);
        assert.equal(briefHashOf(forked.session.resumeCursor), projectBriefHash(BRIEF));
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    );
  });

  it("adds the brief to a resumed thread only when it changed since the thread got it", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        const resume = (projectInstructions: string | undefined, heldBrief: string) =>
          startAgainstPeer("own", {
            threadId: ThreadId.make("brief-resume-thread"),
            serverPort: 0,
            runtimeMode: "full-access",
            resumeCursor: { threadId: "thread-old", projectBriefHash: projectBriefHash(heldBrief) },
            ...(projectInstructions !== undefined ? { projectInstructions } : {}),
          });

        const same = yield* resume(BRIEF, BRIEF);
        assert.deepEqual(injectedTexts(same.requests), []);
        assert.equal(briefHashOf(same.session.resumeCursor), projectBriefHash(BRIEF));

        const changed = yield* resume(BRIEF, "Use npm here.");
        assert.deepEqual(injectedTexts(changed.requests), [`developer: ${BRIEF}`]);
        assert.equal(paramsOf(changed.requests, "thread/inject_items")?.threadId, "thread-old");
        assert.equal(briefHashOf(changed.session.resumeCursor), projectBriefHash(BRIEF));

        const cleared = yield* resume(undefined, BRIEF);
        assert.deepEqual(injectedTexts(cleared.requests), [
          `developer: ${PROJECT_BRIEF_CLEARED_NOTE}`,
        ]);
        assert.equal(briefHashOf(cleared.session.resumeCursor), undefined);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    );
  });

  it("leaves the brief out when Codex's config can't be read, and passes only the brief on a side answer", async () => {
    await Effect.runPromise(
      Effect.gen(function* () {
        // Codex would drop the user's own instructions for ours.
        const unreadable = yield* startAgainstPeer("fail", {
          threadId: ThreadId.make("brief-unreadable-thread"),
          serverPort: 0,
          runtimeMode: "full-access",
          projectInstructions: BRIEF,
        });
        assert.ok(paramsOf(unreadable.requests, "thread/start") !== undefined);
        assert.equal(
          paramsOf(unreadable.requests, "thread/start")?.developerInstructions,
          undefined,
        );
        assert.deepEqual(injectedTexts(unreadable.requests), []);

        const side = yield* startAgainstPeer("own", {
          threadId: sideSessionKey(
            ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a02"),
            SideTurnId.make("b2c4d6e8-1a3b-4c5d-8e9f-0a1b2c3d4e60"),
            null,
          ),
          serverPort: 0,
          runtimeMode: "full-access",
          projectInstructions: BRIEF,
          lockdown: {
            kind: "review",
            signIn: () => Effect.succeed({ kind: "apiKey", apiKey: "sk-test" }),
          },
        });
        assert.ok(paramsOf(side.requests, "thread/start") !== undefined);
        assert.equal(paramsOf(side.requests, "config/read"), undefined);
        assert.equal(paramsOf(side.requests, "thread/start")?.developerInstructions, BRIEF);

        const sideWithoutBrief = yield* startAgainstPeer("own", {
          threadId: sideSessionKey(
            ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a02"),
            SideTurnId.make("b2c4d6e8-1a3b-4c5d-8e9f-0a1b2c3d4e61"),
            null,
          ),
          serverPort: 0,
          runtimeMode: "full-access",
          lockdown: {
            kind: "review",
            signIn: () => Effect.succeed({ kind: "apiKey", apiKey: "sk-test" }),
          },
        });
        assert.equal(paramsOf(sideWithoutBrief.requests, "config/read"), undefined);
        assert.equal(
          paramsOf(sideWithoutBrief.requests, "thread/start")?.developerInstructions,
          undefined,
        );

        const forkedSide = yield* startAgainstPeer("own", {
          threadId: sideSessionKey(
            ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a02"),
            SideTurnId.make("b2c4d6e8-1a3b-4c5d-8e9f-0a1b2c3d4e62"),
            null,
          ),
          serverPort: 0,
          runtimeMode: "full-access",
          projectInstructions: BRIEF,
          lockdown: {
            kind: "ask",
            rolloutPath: "/tmp/copied-rollout.jsonl",
            sourceProviderThreadId: "thread-parent",
            signIn: () => Effect.succeed({ kind: "apiKey", apiKey: "sk-test" }),
          },
        });
        assert.equal(paramsOf(forkedSide.requests, "config/read"), undefined);
        assert.equal(paramsOf(forkedSide.requests, "thread/resume")?.developerInstructions, BRIEF);
        assert.deepEqual(injectedTexts(forkedSide.requests), [`developer: ${BRIEF}`]);
        assert.equal(
          paramsOf(forkedSide.requests, "thread/inject_items")?.threadId,
          "thread-parent",
        );

        const forkedSideWithoutBrief = yield* startAgainstPeer("own", {
          threadId: sideSessionKey(
            ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a02"),
            SideTurnId.make("b2c4d6e8-1a3b-4c5d-8e9f-0a1b2c3d4e63"),
            null,
          ),
          serverPort: 0,
          runtimeMode: "full-access",
          lockdown: {
            kind: "ask",
            rolloutPath: "/tmp/copied-rollout.jsonl",
            sourceProviderThreadId: "thread-parent",
            signIn: () => Effect.succeed({ kind: "apiKey", apiKey: "sk-test" }),
          },
        });
        assert.equal(paramsOf(forkedSideWithoutBrief.requests, "config/read"), undefined);
        assert.equal(
          paramsOf(forkedSideWithoutBrief.requests, "thread/resume")?.developerInstructions,
          undefined,
        );
        assert.deepEqual(injectedTexts(forkedSideWithoutBrief.requests), []);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("20 seconds")),
    );
  });

  it("emits session/exited when the app-server process is killed by a signal", async () => {
    if (process.platform === "win32") return;
    await Effect.runPromise(
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const runtime = yield* makeCodexSessionRuntime({
          threadId: ThreadId.make("signal-exit-thread"),
          serverPort: 0,
          binaryPath: process.execPath,
          cwd: process.cwd(),
          runtimeMode: "full-access",
        }).pipe(
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, {
            ...spawner,
            spawn: () =>
              spawner.spawn(
                ChildProcess.make(process.execPath, [
                  fileURLToPath(
                    new URL(
                      "../../../../../packages/effect-codex-app-server/test/fixtures/codex-app-server-mock-peer.ts",
                      import.meta.url,
                    ),
                  ),
                ]),
              ),
          }),
        );
        const exited = yield* Deferred.make<ProviderEvent>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) =>
            event.method === "session/exited" ? Deferred.succeed(exited, event) : Effect.void,
          ),
          Effect.forkScoped,
        );
        yield* runtime.start();
        assert.ok(runtime.process);
        process.kill(runtime.process.pid, "SIGKILL");
        const exitEvent = yield* Deferred.await(exited);
        assert.equal(exitEvent.method, "session/exited");
        assert.equal(exitEvent.message, "Codex App Server exited with signal SIGKILL.");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.timeout("10 seconds")),
    );
  });
});
