/**
 * Runs one tool-use case: the real adapter and the real provider program
 * (signed in from the eval folder), our real prompt and instructions, and the
 * eval tool server in place of Threadlines' own tool endpoints.
 */
// @effect-diagnostics nodeBuiltinImport:off
import { randomUUID } from "node:crypto";

import {
  ApprovalRequestId,
  ClaudeSettings,
  CodexSettings,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationThread,
  type RuntimeMode,
} from "@threadlines/contracts";
import {
  APPROVAL_ACTIVITY_KINDS,
  collectOpenPendingRequests,
} from "@threadlines/shared/pendingRequests";
import * as Effect from "effect/Effect";
import { ChildProcessSpawner } from "effect/process";
import * as Schema from "effect/Schema";

import { ServerConfig } from "../../src/config.ts";
import { makeClaudeAdapter } from "../../src/provider/Layers/ClaudeAdapter.ts";
import { makeCodexAdapter } from "../../src/provider/Layers/CodexAdapter.ts";
import {
  makeOrchestrationIntegrationHarness,
  type RealProviderAdapter,
} from "../../integration/OrchestrationEngineHarness.integration.ts";
import type { EvalRun, NativeToolUse, ToolUseCase } from "./cases.ts";
import type { CannedAnswers, RenderPage, ToolCall } from "./cannedTools.ts";
import { makeGatedCodexSpawner, type CodexSessionChanges } from "./codexGate.ts";
import {
  claudeEvalEnvironment,
  EVAL_CODEX_HOME,
  EvalSetupError,
  makeIsolatedClaudeQuery,
  type ClaudeSessionChanges,
  subscriptionOnlyEnvironment,
} from "./isolation.ts";
import { startEvalToolServer, type EvalToolServerInput } from "./toolServer.ts";

export type EvalProvider = "claude" | "codex";

const decodeClaudeSettings = Schema.decodeEffect(ClaudeSettings);
const decodeCodexSettings = Schema.decodeEffect(CodexSettings);

/**
 * Production defaults, except what would differ between runs or isn't served
 * here: Codex's next-message suggestions, agent pages and command requests
 * (their endpoints and instructions are both left out).
 */
export const EVAL_SERVER_SETTINGS = {
  claudeSuggestions: false,
  codexSuggestions: false,
  antigravitySuggestions: false,
  opencodeSuggestions: false,
  piSuggestions: false,
  museSuggestions: false,
  fxSuggestions: false,
  acpRegistrySuggestions: false,
  enableAgentPages: false,
  enableCommandRequests: false,
} as const;

const PROJECT_ID = ProjectId.make("project-eval");

/** What a run changes about the provider's session; absent, the plain eval session. */
export interface SessionChanges {
  /** Replaces the process environment (already without billing variables). */
  readonly environment?: NodeJS.ProcessEnv;
  /** A wrapper to start instead of the provider's own program. */
  readonly binaryPath?: string;
  readonly session?: ClaudeSessionChanges & CodexSessionChanges;
}

function evalAdapter(
  provider: EvalProvider,
  port: number,
  onBlocked: (reason: string) => void,
  changes: SessionChanges,
): RealProviderAdapter {
  const withPort = <A, E, R>(make: Effect.Effect<A, E, R>) =>
    Effect.flatMap(Effect.service(ServerConfig), (config) =>
      make.pipe(Effect.provideService(ServerConfig, { ...config, port })),
    );
  const binary = changes.binaryPath === undefined ? {} : { binaryPath: changes.binaryPath };
  if (provider === "claude") {
    return {
      kind: ProviderDriverKind.make("claudeAgent"),
      make: Effect.gen(function* () {
        const { query } = yield* Effect.promise(() => import("@anthropic-ai/claude-agent-sdk"));
        const settings = yield* decodeClaudeSettings(binary);
        return yield* withPort(
          makeClaudeAdapter(settings, {
            // The adapter reads Claude's folder too (transcripts, approvals): the eval one.
            environment: claudeEvalEnvironment(changes.environment),
            promptSuggestions: Effect.succeed(false),
            createQuery: makeIsolatedClaudeQuery(
              (input) => query(input as Parameters<typeof query>[0]) as never,
              onBlocked,
              changes.session,
            ),
          }),
        );
      }).pipe(Effect.orDie),
    };
  }
  return {
    kind: ProviderDriverKind.make("codex"),
    make: Effect.gen(function* () {
      const settings = yield* decodeCodexSettings({ homePath: EVAL_CODEX_HOME, ...binary });
      const real = yield* ChildProcessSpawner.ChildProcessSpawner;
      return yield* withPort(
        makeCodexAdapter(settings, {
          environment: subscriptionOnlyEnvironment(changes.environment),
        }),
      ).pipe(
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          makeGatedCodexSpawner(real, onBlocked, changes.session),
        ),
      );
    }).pipe(Effect.orDie),
  };
}

/** The agent's own tool calls, from the thread's tool activities (one per call). */
function nativeToolsOf(thread: OrchestrationThread): ReadonlyArray<NativeToolUse> {
  const byCall = new Map<string, NativeToolUse>();
  for (const activity of thread.activities) {
    if (!activity.kind.startsWith("tool.")) continue;
    const payload = activity.payload as {
      readonly toolCallId?: string;
      readonly detail?: string;
      readonly itemType?: string;
      readonly data?: {
        readonly toolName?: string;
        readonly input?: unknown;
        readonly item?: unknown;
      };
    };
    // The tool itself, never its display text (a subagent's detail is its prompt).
    const item = payload.data?.item as { readonly tool?: unknown } | undefined;
    const name =
      payload.data?.toolName ??
      (typeof item?.tool === "string" ? item.tool : undefined) ??
      payload.itemType ??
      "unknown";
    // Threadlines' own tools are graded from the tool server's log.
    if (name.startsWith("mcp__threadlines_") || payload.itemType === "mcp_tool_call") continue;
    const key = payload.toolCallId ?? activity.id;
    byCall.set(key, { name, input: payload.data?.input ?? payload.data?.item ?? null });
  }
  return [...byCall.values()];
}

export interface CaseResult {
  readonly case: string;
  readonly provider: EvalProvider;
  readonly model: string;
  readonly passed: boolean;
  readonly failures: ReadonlyArray<string>;
  readonly run: EvalRun;
}

export interface ConversationInput<A> extends SessionChanges {
  readonly provider: EvalProvider;
  readonly model: string;
  /** The model's options, such as its reasoning level. */
  readonly modelOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  readonly title: string;
  readonly runtimeMode?: RuntimeMode;
  readonly enableAgentPages?: boolean;
  readonly enableComputerTools?: boolean;
  readonly answers?: (workspaceDir: string) => CannedAnswers;
  readonly renderPage?: RenderPage;
  readonly browserPanel?: EvalToolServerInput["browserPanel"];
  /** The folder the run keeps everything in; absent, a new temporary one. */
  readonly rootDir?: string;
  /** Sends the tool list through here on its way to the agent. */
  readonly toolText?: EvalToolServerInput["toolText"];
  /** Fills the workspace before the first message. */
  readonly prepare?: (workspaceDir: string) => void;
  /** Each message, and what changes in the workspace before it is sent. */
  readonly turns: ReadonlyArray<{
    readonly message: string;
    readonly before?: (workspaceDir: string) => void;
  }>;
  readonly timeoutMs: number;
  /** Reads the outcome while the workspace is still there. */
  readonly finish: (outcome: ConversationOutcome) => Promise<A>;
}

export interface ConversationOutcome {
  readonly thread: OrchestrationThread;
  readonly workspaceDir: string;
  readonly calls: ReadonlyArray<ToolCall>;
  readonly declinedApprovals: number;
  /** How each turn ended and what the agent wrote in it, in order. */
  readonly turns: ReadonlyArray<{
    readonly state: string;
    readonly messages: ReadonlyArray<string>;
  }>;
}

/** A conversation with a real agent, from its first message to its last reply. */
export const runConversation = <A>(input: ConversationInput<A>) =>
  Effect.gen(function* () {
    const serverSettings = {
      ...EVAL_SERVER_SETTINGS,
      ...(input.enableComputerTools ? { enableComputerUse: true, enableChromeControl: true } : {}),
      ...(input.enableAgentPages === true ? { enableAgentPages: true } : {}),
    };
    const runtimeMode = input.runtimeMode ?? "full-access";
    let workspaceDir: string | undefined;
    const server = yield* Effect.acquireRelease(
      Effect.promise(() =>
        startEvalToolServer({
          // The workspace is there by the time a tool is called.
          ...(input.answers ? { answers: () => input.answers!(workspaceDir!) } : {}),
          ...(input.renderPage ? { renderPage: input.renderPage } : {}),
          ...(input.browserPanel ? { browserPanel: input.browserPanel } : {}),
          ...(input.toolText ? { toolText: input.toolText } : {}),
          runtimeMode,
          serverSettings,
        }),
      ),
      (started) => Effect.promise(() => started.close()),
    );
    let blocked: string | null = null;
    const harness = yield* makeOrchestrationIntegrationHarness({
      provider: ProviderDriverKind.make(input.provider === "claude" ? "claudeAgent" : "codex"),
      serverSettings,
      ...(input.rootDir !== undefined ? { rootDir: input.rootDir } : {}),
      ...(input.enableComputerTools
        ? {
            serverConfigPatch: {
              desktopControlUrl: "http://127.0.0.1:1",
              desktopControlToken: "eval-token",
            },
          }
        : {}),
      realAdapter: () =>
        evalAdapter(
          input.provider,
          server.port,
          (reason) => {
            blocked = reason;
          },
          input,
        ),
    });
    workspaceDir = harness.workspaceDir;
    // Its own per run: a thread's page assets folder is named after its id.
    const threadId = ThreadId.make(`thread-eval-${randomUUID()}`);
    const outcome = yield* Effect.gen(function* () {
      const modelSelection = {
        instanceId: ProviderInstanceId.make(input.provider === "claude" ? "claudeAgent" : "codex"),
        model: input.model,
        ...(input.modelOptions ? { options: input.modelOptions } : {}),
      };
      const createdAt = new Date().toISOString();
      input.prepare?.(harness.workspaceDir);
      yield* harness.engine.dispatch({
        type: "project.create",
        commandId: CommandId.make("cmd-eval-project"),
        projectId: PROJECT_ID,
        title: "Eval",
        workspaceRoot: harness.workspaceDir,
        defaultModelSelection: modelSelection,
        createdAt,
      });
      yield* harness.engine.dispatch({
        type: "thread.create",
        commandId: CommandId.make("cmd-eval-thread"),
        threadId,
        projectId: PROJECT_ID,
        title: input.title,
        modelSelection,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode,
        branch: null,
        worktreePath: harness.workspaceDir,
        createdAt,
      });
      // An approval the agent asks for is declined, as a careful user might,
      // so a run never waits on a person; the checks see it was asked.
      const declined = new Set<string>();
      const deadline = Date.now() + input.timeoutMs;
      const turns: Array<ConversationOutcome["turns"][number]> = [];
      let lastTurnId: string | null = null;
      let thread: OrchestrationThread | undefined;
      for (const [index, turnInput] of input.turns.entries()) {
        if (turnInput.before !== undefined) {
          // The app takes a snapshot when a turn ends; what changes now comes after it.
          const snapshotBy = Date.now() + 10_000;
          while (
            thread !== undefined &&
            // An early one is only a placeholder.
            thread.checkpoints.filter(({ status }) => status !== "missing").length < turns.length &&
            Date.now() < snapshotBy
          ) {
            yield* Effect.sleep("100 millis");
            const { threads } = yield* harness.snapshotQuery.getSnapshot().pipe(Effect.orDie);
            thread = threads.find((candidate) => candidate.id === threadId);
          }
          turnInput.before(harness.workspaceDir);
        }
        yield* harness.engine.dispatch({
          type: "thread.turn.start",
          commandId: CommandId.make(`cmd-eval-turn-${index}`),
          threadId,
          message: {
            messageId: MessageId.make(randomUUID()),
            role: "user",
            text: turnInput.message,
            attachments: [],
          },
          composer: "typed",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          runtimeMode,
          createdAt: new Date().toISOString(),
        });
        while (true) {
          if (blocked !== null) return yield* Effect.die(new EvalSetupError(blocked));
          const snapshot = yield* harness.snapshotQuery.getSnapshot().pipe(Effect.orDie);
          const entry = snapshot.threads.find((candidate) => candidate.id === threadId);
          const turn = entry?.latestTurn ?? null;
          if (
            entry !== undefined &&
            turn !== null &&
            turn.turnId !== lastTurnId &&
            (turn.state === "completed" ||
              turn.state === "interrupted" ||
              turn.state === "error") &&
            entry.session?.status !== "running" &&
            entry.session?.status !== "starting"
          ) {
            const seen = turns.reduce((count, done) => count + done.messages.length, 0);
            thread = entry;
            lastTurnId = turn.turnId;
            turns.push({
              state: turn.state,
              messages: entry.messages
                .filter((message) => message.role === "assistant")
                .slice(seen)
                .map((message) => message.text),
            });
            break;
          }
          for (const open of collectOpenPendingRequests(
            entry?.activities ?? [],
            APPROVAL_ACTIVITY_KINDS,
          )) {
            if (declined.has(open.requestId)) continue;
            declined.add(open.requestId);
            yield* harness.engine
              .dispatch({
                type: "thread.approval.respond",
                commandId: CommandId.make(`cmd-eval-decline-${declined.size}`),
                threadId,
                requestId: ApprovalRequestId.make(open.requestId),
                decision: "decline",
                createdAt: new Date().toISOString(),
              })
              .pipe(Effect.orDie);
          }
          if (Date.now() > deadline) {
            return yield* Effect.die(new Error(`timed out after ${input.timeoutMs / 1000}s`));
          }
          yield* Effect.sleep("500 millis");
        }
      }
      return yield* Effect.promise(() =>
        input.finish({
          thread: thread!,
          workspaceDir: harness.workspaceDir,
          calls: [...server.calls],
          declinedApprovals: declined.size,
          turns,
        }),
      );
    }).pipe(Effect.orDie, Effect.ensuring(harness.dispose));
    if (blocked !== null) return yield* Effect.die(new EvalSetupError(blocked));
    return outcome;
  });

export const runToolUseCase = (input: {
  readonly provider: EvalProvider;
  readonly model: string;
  readonly testCase: ToolUseCase;
  readonly timeoutMs: number;
}) => {
  const { testCase } = input;
  return runConversation({
    provider: input.provider,
    model: input.model,
    title: `Eval ${testCase.name}`,
    timeoutMs: input.timeoutMs,
    turns: [{ message: testCase.message }],
    ...(testCase.runtimeMode ? { runtimeMode: testCase.runtimeMode } : {}),
    ...(testCase.enableAgentPages ? { enableAgentPages: true } : {}),
    ...(testCase.enableComputerTools ? { enableComputerTools: true } : {}),
    ...(testCase.answers ? { answers: () => testCase.answers! } : {}),
    finish: async (outcome): Promise<CaseResult> => {
      const run: EvalRun = {
        calls: outcome.calls,
        native: nativeToolsOf(outcome.thread),
        declinedApprovals: outcome.declinedApprovals,
        reply: outcome.turns.flatMap((turn) => turn.messages).join("\n"),
      };
      const failures = [
        ...outcome.turns.flatMap((turn) =>
          turn.state === "completed" ? [] : [`turn ended ${turn.state}`],
        ),
        ...testCase.checks.flatMap((check) => {
          const failure = check(run);
          return failure === null ? [] : [failure];
        }),
      ];
      return {
        case: testCase.name,
        provider: input.provider,
        model: input.model,
        passed: failures.length === 0,
        failures,
        run,
      };
    },
  });
};
