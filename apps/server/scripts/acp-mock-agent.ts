#!/usr/bin/env node
// @effect-diagnostics nodeBuiltinImport:off
import { appendFileSync } from "node:fs";

import * as Effect from "effect/Effect";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import * as EffectAcpAgent from "effect-acp/agent";
import * as AcpError from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/schema";

const modern = process.env.T3_ACP_MODERN;
let supportsRewind = false;
const requestLogPath = process.env.T3_ACP_REQUEST_LOG_PATH;
const exitLogPath = process.env.T3_ACP_EXIT_LOG_PATH;
const emitToolCalls = process.env.T3_ACP_EMIT_TOOL_CALLS === "1";
const emitInterleavedAssistantToolCalls =
  process.env.T3_ACP_EMIT_INTERLEAVED_ASSISTANT_TOOL_CALLS === "1";
const emitGenericToolPlaceholders = process.env.T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS === "1";
const emitThoughts = process.env.T3_ACP_EMIT_THOUGHTS === "1";
// With the thoughts turn: a running USD cost on the context fill (one cent,
// then a cent and a half more each turn) and fx's per-turn usage on the result.
const reportUsage = process.env.T3_ACP_REPORT_USAGE === "1";
const advertiseHttpMcp = process.env.T3_ACP_ADVERTISE_HTTP_MCP === "1";
const advertiseAdditionalDirectories = process.env.T3_ACP_ADVERTISE_ADDITIONAL_DIRECTORIES === "1";
const advertiseResume = process.env.T3_ACP_ADVERTISE_RESUME === "1";
const advertiseFork = process.env.T3_ACP_ADVERTISE_FORK === "1";
const failFork = process.env.T3_ACP_FAIL_FORK === "1";
const advertiseSystemPromptAppend = process.env.T3_ACP_ADVERTISE_SYSTEM_PROMPT_APPEND === "1";
const emitAskQuestion = process.env.T3_ACP_EMIT_ASK_QUESTION === "1";
const failSetConfigOption = process.env.T3_ACP_FAIL_SET_CONFIG_OPTION === "1";
// Refuses every option change until the user signs in.
const authRequiredOnSetConfigOption = process.env.T3_ACP_FAIL_SET_CONFIG_OPTION === "auth";
const exitOnSetConfigOption = process.env.T3_ACP_EXIT_ON_SET_CONFIG_OPTION === "1";
const promptResponseText = process.env.T3_ACP_PROMPT_RESPONSE_TEXT;
/** Refuses to reopen a saved session, as an agent that no longer has it does. */
const failLoadSession = process.env.T3_ACP_FAIL_LOAD_SESSION === "1";
/** `agentInfo` to report on `initialize`, as JSON (`{"name":…,"version":…}`). */
const agentInfo = process.env.T3_ACP_AGENT_INFO;
/** Refuses the first prompt it gets, as an agent that errors before taking it does. */
let failFirstPrompt =
  process.env.T3_ACP_FAIL_FIRST_PROMPT === "1" ||
  process.env.T3_ACP_FAIL_FIRST_PROMPT === "quota" ||
  process.env.T3_ACP_FAIL_FIRST_PROMPT === "overloaded"
    ? process.env.T3_ACP_FAIL_FIRST_PROMPT
    : undefined;
/** Ends every prompt with this stop reason and no reply, as a refusing model does. */
const silentPromptStopReason = process.env.T3_ACP_SILENT_PROMPT_STOP_REASON;
/** fx's retry notice, sent before that silent stop. */
const silentPromptStatus = process.env.T3_ACP_SILENT_PROMPT_STATUS;
// An agent that lists sign-in methods and refuses a session until signed in.
// "1": signing in never helps. "until-authenticated": it does, for the life
// of the process, so a start that authenticates first gets a session; this
// agent can also sign out.
const authRequired = process.env.T3_ACP_AUTH_REQUIRED === "1";
const authUntilSignedIn = process.env.T3_ACP_AUTH_REQUIRED === "until-authenticated";
// While signing in, asks a client that can open pages to open this one first.
const authPageUrl = process.env.T3_ACP_AUTH_PAGE_URL;
// The older API shape: `modes` / `models` fields, no config options.
const legacyControls = process.env.T3_ACP_LEGACY_CONTROLS === "1";
// An agent with a permission-style mode option and no model choice.
const noModelChoice = process.env.T3_ACP_NO_MODEL === "1";
// Announces a changed option list at the start of each prompt.
const emitConfigOptionUpdate = process.env.T3_ACP_EMIT_CONFIG_OPTION_UPDATE === "1";
const emitPromptSuggestionDuring = process.env.T3_ACP_EMIT_PROMPT_SUGGESTION_DURING;
const emitPromptSuggestionAfter = process.env.T3_ACP_EMIT_PROMPT_SUGGESTION_AFTER;
const emitCompaction = process.env.T3_ACP_EMIT_COMPACTION === "1";
const promptSuggestionAfterDelayMs = Number(
  process.env.T3_ACP_PROMPT_SUGGESTION_AFTER_DELAY_MS ?? "25",
);
const withdrawPromptSuggestionAfterMs = process.env.T3_ACP_WITHDRAW_PROMPT_SUGGESTION_AFTER_MS
  ? Number(process.env.T3_ACP_WITHDRAW_PROMPT_SUGGESTION_AFTER_MS)
  : undefined;
const sessionId = "mock-session-1";

let signedIn = false;
let clientOpensPages = false;
let clientSupportsPromptSuggestions = false;
let clientSupportsCompaction = false;
let currentModeId = "ask";
let currentModelId = "default";
let parameterizedModelPicker = false;
let currentReasoning = "medium";
let currentContext = "272k";
let currentFast = false;
let runningCostUsd = 0;
let promptsAnswered = 0;
const cancelledSessions = new Set<string>();

function logExit(reason: string): void {
  if (!exitLogPath) {
    return;
  }
  appendFileSync(exitLogPath, `${reason}\n`, "utf8");
}

process.once("SIGTERM", () => {
  logExit("SIGTERM");
  process.exit(0);
});

process.once("SIGINT", () => {
  logExit("SIGINT");
  process.exit(0);
});

process.once("exit", (code) => {
  logExit(`exit:${code}`);
});

/** The session's options, with `modelId`'s own when another model is asked about. */
function configOptions(
  modelId: string = currentModelId,
): ReadonlyArray<AcpSchema.SessionConfigOption> {
  if (noModelChoice) {
    return [
      {
        id: "permission",
        name: "Permissions",
        category: "mode",
        type: "select",
        currentValue: currentModeId,
        options: availableModes.map((mode) => ({ value: mode.id, name: mode.name })),
      },
    ];
  }
  if (parameterizedModelPicker) {
    const baseOptions: Array<AcpSchema.SessionConfigOption> = [
      {
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: currentModeId,
        options: availableModes.map((mode) => ({
          value: mode.id,
          name: mode.name,
          ...(mode.description ? { description: mode.description } : {}),
        })),
      },
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModelId,
        options: [
          { value: "default", name: "Auto" },
          { value: "composer-2", name: "Composer 2" },
          { value: "gpt-5.4", name: "GPT-5.4" },
          { value: "claude-opus-4-6", name: "Opus 4.6" },
        ],
      },
    ];

    switch (modelId) {
      case "gpt-5.4":
        return [
          ...baseOptions,
          {
            id: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: currentReasoning,
            options: [
              { value: "none", name: "None" },
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "extra-high", name: "Extra High" },
            ],
          },
          {
            id: "context",
            name: "Context",
            category: "model_config",
            type: "select",
            currentValue: currentContext,
            options: [
              { value: "272k", name: "272K" },
              { value: "1m", name: "1M" },
            ],
          },
          {
            id: "fast",
            name: "Fast",
            category: "model_config",
            type: "select",
            currentValue: String(currentFast),
            options: [
              { value: "false", name: "Off" },
              { value: "true", name: "Fast" },
            ],
          },
        ];
      case "composer-2":
        return [
          ...baseOptions,
          {
            id: "fast",
            name: "Fast",
            category: "model_config",
            type: "select",
            currentValue: String(currentFast),
            options: [
              { value: "false", name: "Off" },
              { value: "true", name: "Fast" },
            ],
          },
        ];
      case "claude-opus-4-6":
        return [
          ...baseOptions,
          {
            id: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: currentReasoning,
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
            ],
          },
          {
            id: "thinking",
            name: "Thinking",
            category: "model_config",
            type: "boolean",
            currentValue: true,
          },
        ];
      default:
        return baseOptions;
    }
  }

  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: currentModelId,
      options: [
        { value: "default", name: "Auto" },
        { value: "composer-2", name: "Composer 2" },
        { value: "composer-2[fast=true]", name: "Composer 2 Fast" },
        { value: "gpt-5.3-codex[reasoning=medium,fast=false]", name: "Codex 5.3" },
      ],
    },
  ];
}

const availableModes: ReadonlyArray<AcpSchema.SessionMode> = [
  {
    id: "ask",
    name: "Ask",
    description: "Request permission before making any changes",
  },
  {
    id: "architect",
    name: "Architect",
    description: "Design and plan software systems without implementation",
  },
  {
    id: "code",
    name: "Code",
    description: "Write and modify code with full tool access",
  },
];

function modeState(): AcpSchema.SessionModeState {
  return {
    currentModeId,
    availableModes,
  };
}

const program = Effect.gen(function* () {
  const agent = yield* EffectAcpAgent.AcpAgent;

  yield* agent.handleInitialize((request) =>
    Effect.sync(() => {
      supportsRewind =
        request.clientCapabilities?.session?.cursors != null &&
        request.clientCapabilities.session.rewind != null;
      parameterizedModelPicker =
        request.clientCapabilities?._meta?.parameterizedModelPicker === true;
      clientOpensPages =
        request.clientCapabilities?.elicitation?.url !== undefined &&
        request.clientCapabilities.elicitation.url !== null;
      clientSupportsPromptSuggestions =
        request.clientCapabilities?.session?.promptSuggestions !== undefined &&
        request.clientCapabilities.session.promptSuggestions !== null;
      clientSupportsCompaction =
        request.clientCapabilities?.session?.compaction !== undefined &&
        request.clientCapabilities.session.compaction !== null;
      return {
        protocolVersion: 1,
        ...(agentInfo ? { agentInfo: JSON.parse(agentInfo) as AcpSchema.Implementation } : {}),
        agentCapabilities: {
          loadSession: true,
          ...(modern ? { quota: {}, sessionCapabilities: { title: {} } } : {}),
          ...(advertiseHttpMcp ? { mcpCapabilities: { http: true } } : {}),
          ...(advertiseResume || advertiseAdditionalDirectories || advertiseFork
            ? {
                sessionCapabilities: {
                  ...(advertiseResume ? { resume: {} } : {}),
                  ...(advertiseAdditionalDirectories ? { additionalDirectories: {} } : {}),
                  ...(advertiseFork ? { fork: {} } : {}),
                },
              }
            : {}),
          ...(advertiseSystemPromptAppend
            ? { _meta: { antigravity: { systemPrompt: { append: true } } } }
            : {}),
          ...(authUntilSignedIn ? { auth: { logout: {} } } : {}),
        },
        ...(authRequired || authUntilSignedIn
          ? { authMethods: [{ id: "mock-login", name: "Log in to Mock" }] }
          : {}),
      };
    }),
  );

  yield* agent.handleAuthenticate(() =>
    Effect.gen(function* () {
      if (authPageUrl && clientOpensPages) {
        const answer = yield* agent.client.extRequest("elicitation/create", {
          mode: "url",
          url: authPageUrl,
          message: "Open this page to sign in to Mock.",
        });
        const accepted =
          typeof answer === "object" &&
          answer !== null &&
          "action" in answer &&
          answer.action === "accept";
        if (!accepted) {
          return yield* AcpError.AcpRequestError.invalidParams(
            "The sign-in page was not opened",
            {},
          );
        }
      }
      signedIn = true;
      return {};
    }),
  );

  yield* agent.handleLogout(() =>
    Effect.sync(() => {
      signedIn = false;
      return {};
    }),
  );

  yield* agent.handleCreateSession(() =>
    authRequired || (authUntilSignedIn && !signedIn)
      ? Effect.fail(AcpError.AcpRequestError.authRequired())
      : Effect.succeed(
          legacyControls
            ? {
                sessionId,
                modes: modeState(),
                models: {
                  currentModelId: currentModelId,
                  availableModels: [
                    { modelId: "default", name: "Auto" },
                    { modelId: "composer-2", name: "Composer 2" },
                  ],
                },
              }
            : {
                sessionId,
                modes: modeState(),
                configOptions: configOptions(),
              },
        ),
  );

  yield* agent.handleSetSessionModel((request) =>
    Effect.sync(() => {
      currentModelId = request.modelId;
      return {};
    }),
  );

  yield* agent.handleLoadSession((request) =>
    failLoadSession
      ? Effect.fail(AcpError.AcpRequestError.invalidParams("Session not found", {}))
      : agent.client
          .sessionUpdate({
            sessionId: String(request.sessionId ?? sessionId),
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "replay" },
            },
          })
          .pipe(
            Effect.andThen(
              emitCompaction && clientSupportsCompaction
                ? agent.client.sessionUpdate({
                    sessionId: String(request.sessionId ?? sessionId),
                    update: {
                      sessionUpdate: "compaction_update",
                      compactionId: "replayed-compaction",
                      status: "completed",
                    },
                  })
                : Effect.void,
            ),
            Effect.as({
              modes: modeState(),
              configOptions: configOptions(),
            }),
          ),
  );

  yield* agent.handleResumeSession(() =>
    authRequired || (authUntilSignedIn && !signedIn)
      ? Effect.fail(AcpError.AcpRequestError.authRequired())
      : failLoadSession
        ? Effect.fail(AcpError.AcpRequestError.invalidParams("Session not found", {}))
        : Effect.succeed({
            modes: modeState(),
            configOptions: configOptions(),
          }),
  );

  yield* agent.handleForkSession((request) =>
    failFork
      ? Effect.fail(AcpError.AcpRequestError.resourceNotFound(request.sessionId))
      : Effect.succeed({
          sessionId: `${request.sessionId}-fork`,
          modes: modeState(),
          configOptions: configOptions(),
        }),
  );

  yield* agent.handleSetSessionConfigOption((request) =>
    Effect.gen(function* () {
      if (exitOnSetConfigOption) {
        return yield* Effect.sync(() => {
          process.exit(7);
        });
      }
      if (authRequiredOnSetConfigOption) {
        return yield* AcpError.AcpRequestError.authRequired();
      }
      if (failSetConfigOption) {
        return yield* AcpError.AcpRequestError.invalidParams(
          "Mock invalid params for session/set_config_option",
          {
            method: "session/set_config_option",
            params: request,
          },
        );
      }
      if (
        (request.configId === "mode" || request.configId === "permission") &&
        typeof request.value === "string"
      ) {
        currentModeId = request.value;
      }
      if (request.configId === "model" && typeof request.value === "string") {
        currentModelId = request.value;
      }
      if (request.configId === "reasoning" && typeof request.value === "string") {
        currentReasoning = request.value;
      }
      if (request.configId === "context" && typeof request.value === "string") {
        currentContext = request.value;
      }
      if (request.configId === "fast") {
        currentFast = request.value === true || request.value === "true";
      }
      return {
        configOptions: configOptions(),
      };
    }),
  );

  yield* agent.handleCancel(({ sessionId }) =>
    Effect.sync(() => {
      cancelledSessions.add(String(sessionId ?? "mock-session-1"));
    }),
  );

  let turnNumber = 0;
  if (modern) {
    yield* agent.handleSetSessionTitle(({ title }) => Effect.succeed({ title: title.trim() }));
    yield* agent.handleQuotaStatus(() =>
      Effect.succeed({
        pools: [
          {
            poolId: "plan",
            url: "https://example.org/manage",
            meters: [{ meterId: "week", usedPercent: 42 }],
          },
        ],
      }),
    );
    yield* agent.handleRewindSession(({ sessionId, cursorId }) =>
      cursorId === "point"
        ? agent.client
            .sessionUpdate({ sessionId, update: { sessionUpdate: "session_rewound", cursorId } })
            .pipe(Effect.as({}))
        : Effect.fail(AcpError.AcpRequestError.invalidParams("Invalid cursor")),
    );
  }

  yield* agent.handlePrompt((request) =>
    Effect.gen(function* () {
      const requestedSessionId = String(request.sessionId ?? sessionId);

      if (modern === "cancel") return yield* AcpError.AcpRequestError.requestCancelled();
      if (modern && supportsRewind) {
        const send = (update: AcpSchema.SessionUpdate) =>
          agent.client.sessionUpdate({ sessionId: requestedSessionId, update });
        if (modern === "after") {
          if (++turnNumber === 1) {
            yield* send({
              sessionUpdate: "agent_message_chunk",
              messageId: "reply",
              content: { type: "text", text: "response" },
            });
            yield* send({
              sessionUpdate: "cursor_update",
              cursorId: "after",
              anchor: { type: "agent_message", messageId: "reply", position: "after" },
            });
            return { stopReason: "end_turn" as const };
          }
          yield* send({ sessionUpdate: "session_rewound", cursorId: "after" });
          return yield* AcpError.AcpRequestError.requestCancelled();
        }
        yield* send({
          sessionUpdate: "user_message_chunk",
          messageId: "remote",
          content: { type: "text", text: "hello" },
        });
        yield* send({
          sessionUpdate: "cursor_update",
          cursorId: "point",
          anchor: { type: "user_message", messageId: "remote", position: "before" },
          capabilities: { rewind: {} },
        });
        yield* send({
          sessionUpdate: "cursor_update",
          cursorId: "point",
          ...(modern === "revoke" ? { capabilities: null } : {}),
        });
        yield* send({ sessionUpdate: "session_info_update", title: "New title" });
        yield* agent.client.quotaStatusUpdate({ pools: [] });
        if (modern === "autonomous") {
          yield* send({ sessionUpdate: "session_rewound", cursorId: "point" });
          return yield* AcpError.AcpRequestError.requestCancelled();
        }
        return { stopReason: "end_turn" as const };
      }
      if (failFirstPrompt !== undefined) {
        const mode = failFirstPrompt;
        failFirstPrompt = undefined;
        return yield* mode === "quota"
          ? AcpError.AcpRequestError.quotaExceeded("Cannot continue right now.")
          : mode === "overloaded"
            ? AcpError.AcpRequestError.overloaded("Service is temporarily busy.")
            : AcpError.AcpRequestError.invalidParams("The mock agent refused this prompt.");
      }

      if (silentPromptStopReason) {
        if (silentPromptStatus) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "session_info_update",
              _meta: { fx: { modelResponseRecovery: { message: silentPromptStatus } } },
            },
          });
        }
        return { stopReason: silentPromptStopReason as "refusal" };
      }

      if (emitConfigOptionUpdate) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "config_option_update",
            configOptions: [
              {
                id: "effort",
                name: "Effort",
                category: "thought_level",
                type: "select",
                currentValue: "high",
                options: [
                  { value: "low", name: "Low" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          },
        });
      }

      if (emitInterleavedAssistantToolCalls) {
        const toolCallId = "tool-call-1";

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "before tool" },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              command: ["echo", "hello"],
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            rawOutput: {
              exitCode: 0,
              stdout: "hello",
              stderr: "",
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "after tool" },
          },
        });

        return { stopReason: "end_turn" };
      }

      if (emitToolCalls) {
        const toolCallId = "tool-call-1";
        const toolCommand = process.env.T3_ACP_TOOL_COMMAND
          ? process.env.T3_ACP_TOOL_COMMAND.split(" ")
          : ["cat", "server/package.json"];
        const toolCommandText = toolCommand.join(" ");

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "pending",
            rawInput: {
              command: toolCommand,
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
          },
        });

        const permission = yield* agent.client.requestPermission({
          sessionId: requestedSessionId,
          toolCall: {
            toolCallId,
            title: `\`${toolCommandText}\``,
            kind: "execute",
            status: "pending",
            content: [
              {
                type: "content",
                content: {
                  type: "text",
                  text: `Not in allowlist: ${toolCommandText}`,
                },
              },
            ],
          },
          options: [
            { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow-always", name: "Allow always", kind: "allow_always" },
            { optionId: "reject-once", name: "Reject", kind: "reject_once" },
          ],
        });

        const cancelled =
          cancelledSessions.delete(requestedSessionId) ||
          permission.outcome.outcome === "cancelled";

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            title: "Terminal",
            kind: "execute",
            status: "completed",
            rawOutput: {
              exitCode: 0,
              stdout: '{ "name": "threadlines" }',
              stderr: "",
            },
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "hello from mock" },
          },
        });

        return { stopReason: cancelled ? "cancelled" : "end_turn" };
      }

      if (emitThoughts) {
        // fx's shape: a run of thought chunks, then the reply, then the
        // context fill for the turn.
        for (const text of ["Checking the ", "workspace first."]) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text } },
          });
        }
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "all set" },
          },
        });
        promptsAnswered += 1;
        runningCostUsd += promptsAnswered === 1 ? 0.01 : 0.015;
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "usage_update",
            used: 11_767,
            size: 256_000,
            ...(reportUsage ? { cost: { amount: runningCostUsd, currency: "USD" } } : {}),
          },
        });
        return reportUsage
          ? {
              stopReason: "end_turn",
              // fx 0.0.14's names; input includes the cached part.
              usage: {
                inputTokens: 5_111,
                outputTokens: 53,
                reasoningTokens: 5,
                cacheReadTokens: 4_000,
              },
            }
          : { stopReason: "end_turn" };
      }

      if (emitGenericToolPlaceholders) {
        const toolCallId = "tool-call-generic-1";

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "Read File",
            kind: "read",
            status: "pending",
            rawInput: {},
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "in_progress",
          },
        });

        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId,
            status: "completed",
            rawOutput: {
              content: "package.json\n",
            },
          },
        });

        return { stopReason: "end_turn" };
      }

      if (emitAskQuestion) {
        yield* agent.client.extRequest("cursor/ask_question", {
          toolCallId: "ask-question-tool-call-1",
          title: "Question",
          questions: [
            {
              id: "scope",
              prompt: "Which scope?",
              options: [
                { id: "workspace", label: "Workspace" },
                { id: "session", label: "Session" },
              ],
            },
          ],
        });

        return { stopReason: "end_turn" };
      }

      yield* agent.client.sessionUpdate({
        sessionId: requestedSessionId,
        update: {
          sessionUpdate: "plan",
          entries: [
            {
              content: "Inspect mock ACP state",
              priority: "high",
              status: "completed",
            },
            {
              content: "Implement the requested change",
              priority: "high",
              status: "in_progress",
            },
          ],
        },
      });

      yield* agent.client.sessionUpdate({
        sessionId: requestedSessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: promptResponseText ?? "hello from mock" },
        },
      });

      if (emitCompaction && clientSupportsCompaction) {
        const promptText = request.prompt
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n");
        if (promptText.includes("__compaction_mid_turn__")) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_summary_chunk",
              compactionId: "cmp-mid-1",
              content: { type: "text", text: "Summary part 1. " },
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_update",
              compactionId: "cmp-mid-1",
              status: "in_progress",
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_summary_chunk",
              compactionId: "cmp-mid-1",
              content: { type: "text", text: "Summary part 2." },
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_update",
              compactionId: "cmp-mid-1",
              status: "completed",
            },
          });
          // Post-completion summary chunk and repeated update with the same ID must patch in place.
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_summary_chunk",
              compactionId: "cmp-mid-1",
              content: { type: "text", text: " Extra." },
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_update",
              compactionId: "cmp-mid-1",
              status: "completed",
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "usage_update",
              used: 18_000,
              size: 200_000,
            },
          });
        } else if (promptText.includes("__compaction_idle_overlap_start__")) {
          yield* Effect.sleep(15).pipe(
            Effect.andThen(
              agent.client.sessionUpdate({
                sessionId: requestedSessionId,
                update: {
                  sessionUpdate: "compaction_update",
                  compactionId: "cmp-idle-overlap",
                  status: "in_progress",
                },
              }),
            ),
            Effect.ignore,
            Effect.forkDetach,
          );
        } else if (promptText.includes("__compaction_idle_overlap_finish__")) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_update",
              compactionId: "cmp-idle-overlap",
              status: "completed",
            },
          });
        } else if (promptText.includes("__compaction_idle__")) {
          yield* Effect.sleep(20).pipe(
            Effect.andThen(
              agent.client.sessionUpdate({
                sessionId: requestedSessionId,
                update: {
                  sessionUpdate: "compaction_update",
                  compactionId: "cmp-idle-1",
                  status: "in_progress",
                },
              }),
            ),
            Effect.andThen(Effect.sleep(40)),
            Effect.andThen(
              agent.client.sessionUpdate({
                sessionId: requestedSessionId,
                update: {
                  sessionUpdate: "compaction_update",
                  compactionId: "cmp-idle-1",
                  status: "completed",
                },
              }),
            ),
            Effect.ignore,
            Effect.forkDetach,
          );
        } else if (promptText.includes("__compaction_rewind__")) {
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "user_message_chunk",
              messageId: "rewind-user-msg",
              content: { type: "text", text: "rewind turn" },
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "compaction_update",
              compactionId: "cmp-rewind-1",
              status: "in_progress",
            },
          });
          // Emit the cursor AFTER compaction started (late cursor arrival) anchored to the earlier user_message.
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "cursor_update",
              cursorId: "before-cmp-rewind",
              anchor: { type: "user_message", messageId: "rewind-user-msg", position: "after" },
              capabilities: { rewind: {} },
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: requestedSessionId,
            update: {
              sessionUpdate: "session_rewound",
              cursorId: "before-cmp-rewind",
            },
          });
        }
      }

      if (clientSupportsPromptSuggestions && emitPromptSuggestionDuring !== undefined) {
        yield* agent.client.sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "prompt_suggestions_update",
            suggestions:
              emitPromptSuggestionDuring.length === 0
                ? []
                : [{ prompt: [{ type: "text", text: emitPromptSuggestionDuring }] }],
          },
        });
      }

      if (clientSupportsPromptSuggestions && emitPromptSuggestionAfter !== undefined) {
        const text = emitPromptSuggestionAfter;
        yield* Effect.sleep(promptSuggestionAfterDelayMs).pipe(
          Effect.andThen(
            agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "prompt_suggestions_update",
                suggestions: text.length === 0 ? [] : [{ prompt: [{ type: "text", text }] }],
              },
            }),
          ),
          Effect.ignore,
          Effect.forkDetach,
        );
      }

      if (
        clientSupportsPromptSuggestions &&
        withdrawPromptSuggestionAfterMs !== undefined &&
        Number.isFinite(withdrawPromptSuggestionAfterMs)
      ) {
        yield* Effect.sleep(withdrawPromptSuggestionAfterMs).pipe(
          Effect.andThen(
            agent.client.sessionUpdate({
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "prompt_suggestions_update",
                suggestions: [],
              },
            }),
          ),
          Effect.ignore,
          Effect.forkDetach,
        );
      }

      return { stopReason: "end_turn" };
    }),
  );

  yield* agent.handleUnknownExtRequest((method, params) => {
    // Cursor's own catalog: every model with its options, no model switched.
    if (method === "cursor/list_available_models" && parameterizedModelPicker) {
      return Effect.succeed({
        models: ["default", "composer-2", "gpt-5.4", "claude-opus-4-6"].map((value) => ({
          value,
          name: value,
          configOptions: configOptions(value).filter(
            (option) => option.id !== "mode" && option.id !== "model",
          ),
        })),
      });
    }
    if (method !== "session/mode/set" && method !== "session/set_mode") {
      return Effect.fail(AcpError.AcpRequestError.methodNotFound(method));
    }

    const nextModeId =
      typeof params === "object" &&
      params !== null &&
      "modeId" in params &&
      typeof params.modeId === "string"
        ? params.modeId
        : typeof params === "object" &&
            params !== null &&
            "mode" in params &&
            typeof params.mode === "string"
          ? params.mode
          : undefined;
    const requestedSessionId =
      typeof params === "object" &&
      params !== null &&
      "sessionId" in params &&
      typeof params.sessionId === "string"
        ? params.sessionId
        : sessionId;

    if (typeof nextModeId === "string" && nextModeId.trim()) {
      currentModeId = nextModeId.trim();
      return agent.client
        .sessionUpdate({
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "current_mode_update",
            currentModeId,
          },
        })
        .pipe(Effect.as({}));
    }

    return Effect.succeed({});
  });

  return yield* Effect.never;
}).pipe(
  Effect.provide(
    EffectAcpAgent.layerStdio(
      requestLogPath
        ? {
            logIncoming: true,
            logger: (event) => {
              if (event.direction !== "incoming" || event.stage !== "raw") {
                return Effect.void;
              }
              if (typeof event.payload !== "string") {
                return Effect.void;
              }
              const payload = event.payload;
              return Effect.sync(() => {
                appendFileSync(
                  requestLogPath,
                  payload.endsWith("\n") ? payload : `${payload}\n`,
                  "utf8",
                );
              });
            },
          }
        : {},
    ),
  ),
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

NodeRuntime.runMain(program);
