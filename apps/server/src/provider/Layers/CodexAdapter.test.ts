// @effect-diagnostics nodeBuiltinImport:off
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ApprovalRequestId,
  CodexSettings,
  EventId,
  MessageId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderItemId,
  type ProviderApprovalDecision,
  type ProviderEvent,
  type ProviderSession,
  type ProviderStartReviewResult,
  type ProviderRealtimeVoicesList,
  type ProviderTurnStartResult,
  type ProviderUserInputAnswers,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { createModelSelection } from "@threadlines/shared/model";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, vi } from "@effect/vitest";

import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
import * as TestClock from "effect/testing/TestClock";
import * as CodexErrors from "effect-codex-app-server/errors";
import type * as CodexClient from "effect-codex-app-server/client";
import type * as EffectCodexSchema from "effect-codex-app-server/schema";

import { attachmentRelativePath } from "../../attachmentStore.ts";
import type { TrackedAgentProcess } from "../agentProcessLedger.ts";
import {
  isProcessRunning,
  startTestAgentProcess,
  type TestAgentProcess,
} from "../testAgentProcess.ts";
import { ServerConfig } from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import {
  TokenUsageTelemetry,
  type TokenUsageTelemetrySample,
} from "../../telemetry/TokenUsageTelemetry.ts";
import {
  type ProviderAdapterError,
  ProviderAdapterRequestError,
  ProviderAdapterValidationError,
} from "../Errors.ts";
import type { CodexAdapterShape } from "../Services/CodexAdapter.ts";
import { ProviderSessionDirectory } from "../Services/ProviderSessionDirectory.ts";
import {
  type CodexSessionRuntimeOptions,
  type CodexSessionRuntimeRealtimeStartInput,
  type CodexSessionRuntimeSendTurnInput,
  type CodexSessionRuntimeSetGoalInput,
  type CodexSessionRuntimeShape,
  type CodexSessionRuntimeStartReviewInput,
  type CodexSessionRuntimeSteerTurnInput,
  type CodexThreadGoal,
  type CodexThreadSnapshot,
} from "./CodexSessionRuntime.ts";
import {
  codexFailureCategory,
  describeCodexTerminalInput,
  makeCodexAdapter,
} from "./CodexAdapter.ts";
import { makeLaunchGate, withLaunchGateClosed } from "../managedRuntime/LaunchGate.ts";

const isProviderAdapterRequestError = Schema.is(ProviderAdapterRequestError);
const isProviderAdapterValidationError = Schema.is(ProviderAdapterValidationError);
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

it.effect("discovers compatible root Codex conversations without exposing subagents", () => {
  const requests: Array<{ readonly method: string; readonly payload: unknown }> = [];
  const listedThread = (id: string, source: unknown, parentThreadId?: string) => ({
    id,
    sessionId: `session-${id}`,
    source,
    name: id === "root-readable" ? "Readable session" : null,
    preview: `Preview for ${id}`,
    cwd: "/tmp/project",
    cliVersion: "0.145.0",
    projectId: null,
    modelProvider: "openai",
    createdAt: 1_760_000_000,
    updatedAt: 1_760_000_100,
    recencyAt: 1_760_000_200,
    ephemeral: false,
    status: { type: "idle" },
    turns: [],
    ...(parentThreadId ? { parentThreadId } : {}),
  });
  const readableThread = {
    ...listedThread("root-readable", "cli"),
    turns: [
      {
        id: "turn-1",
        startedAt: 1_760_000_010,
        status: "completed",
        items: [
          { id: "item-user", type: "userMessage", content: [{ type: "text", text: "Hello" }] },
          { id: "item-assistant", type: "agentMessage", text: "Hi there" },
        ],
      },
    ],
  };
  const request = ((method: string, payload: unknown) => {
    requests.push({ method, payload });
    switch (method) {
      case "initialize":
        return Effect.succeed({ userAgent: "codex_cli_rs/0.145.0" });
      case "thread/list":
        return Effect.succeed({
          data: [
            listedThread("root-readable", "cli"),
            listedThread("root-paginated", "vscode"),
            {
              ...listedThread("threadlines-managed", "appServer"),
              threadSource: "threadlines",
            },
            listedThread(
              "child-thread",
              { subAgent: { thread_spawn: { depth: 1, parent_thread_id: "root-readable" } } },
              "root-readable",
            ),
          ],
          nextCursor: "next-page",
        });
      case "thread/read":
        return (payload as { readonly threadId: string }).threadId === "root-paginated"
          ? Effect.fail(
              CodexErrors.CodexAppServerRequestError.internalError(
                "paginated threads do not support full history reads",
              ),
            )
          : Effect.succeed({ thread: readableThread });
      default:
        return Effect.die(new Error(`Unexpected Codex request: ${method}`));
    }
  }) as unknown as CodexClient.CodexAppServerClientShape["request"];
  const client = {
    request,
    notify: () => Effect.void,
  } as unknown as CodexClient.CodexAppServerClientShape;

  return Effect.scoped(
    Effect.gen(function* () {
      const adapter = yield* makeCodexAdapter(decodeCodexSettings({}), {
        makeAppServerClient: () => Effect.succeed(client),
      });
      const page = yield* adapter.listExternalThreads!({
        providerInstanceId: ProviderInstanceId.make("codex"),
        cwd: "/tmp/project",
        limit: 20,
      });

      assert.deepStrictEqual(
        page.data.map((candidate) => [candidate.providerThreadId, candidate.canImport]),
        [
          ["root-readable", true],
          ["root-paginated", false],
        ],
      );
      assert.match(page.data[1]?.unavailableReason ?? "", /paginated history/i);
      assert.equal(page.nextCursor, "next-page");
      assert.equal(
        requests.some(
          (entry) =>
            entry.method === "thread/read" &&
            (entry.payload as { readonly threadId?: string }).threadId === "threadlines-managed",
        ),
        false,
      );
      assert.deepStrictEqual(requests.find((entry) => entry.method === "thread/list")?.payload, {
        cwd: "/tmp/project",
        limit: 20,
        sortKey: "recency_at",
        sortDirection: "desc",
        sourceKinds: ["cli", "vscode", "exec", "appServer", "unknown"],
        useStateDbOnly: true,
      });

      const snapshot = yield* adapter.readExternalThread!({
        providerThreadId: "root-readable",
        expectedCwd: "/tmp/project",
      });
      assert.deepStrictEqual(
        snapshot.messages.map((message) => [message.role, message.text]),
        [
          ["user", "Hello"],
          ["assistant", "Hi there"],
        ],
      );
    }),
  ).pipe(
    Effect.provide(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd()), NodeServices.layer),
    ),
  );
});

// Test-local service tag so the rest of the file can keep using `yield* CodexAdapter`.
class CodexAdapter extends Context.Service<CodexAdapter, CodexAdapterShape>()(
  "test/CodexAdapter",
) {}

const asThreadId = (value: string): ThreadId => ThreadId.make(value);
const asTurnId = (value: string): TurnId => TurnId.make(value);
const asEventId = (value: string): EventId => EventId.make(value);
const asItemId = (value: string): ProviderItemId => ProviderItemId.make(value);
const asMessageId = (value: string): MessageId => MessageId.make(value);

function makeStoredThread(input: {
  readonly id: string;
  readonly parentThreadId: string;
  readonly items?: ReadonlyArray<unknown>;
  readonly startedAt?: number;
  readonly historyMode?: "legacy" | "paginated";
  readonly canAcceptDirectInput?: boolean | null;
}): EffectCodexSchema.V2ThreadReadResponse["thread"] {
  return {
    id: input.id,
    parentThreadId: input.parentThreadId,
    historyMode: input.historyMode ?? "legacy",
    ...(input.canAcceptDirectInput !== undefined
      ? { canAcceptDirectInput: input.canAcceptDirectInput }
      : {}),
    source: {
      subAgent: {
        thread_spawn: {
          depth: 1,
          parent_thread_id: input.parentThreadId,
        },
      },
    },
    turns: [
      {
        id: `turn-${input.id}`,
        items: input.items ?? [],
        status: "completed",
        ...(input.startedAt !== undefined ? { startedAt: input.startedAt } : {}),
      },
    ],
  } as unknown as EffectCodexSchema.V2ThreadReadResponse["thread"];
}

class FakeCodexRuntime implements CodexSessionRuntimeShape {
  private readonly eventQueue = Effect.runSync(Queue.unbounded<ProviderEvent>());
  private readonly now = "2026-01-01T00:00:00.000Z";

  public readonly initializeOnlyImpl = vi.fn((): Promise<void> => Promise.resolve(undefined));

  public readonly startImpl = vi.fn(
    (overrides?: {
      readonly model?: string | undefined;
      readonly cwd?: string | undefined;
      readonly resumeCursor?: unknown;
    }): Promise<ProviderSession> =>
      Promise.resolve({
        provider: ProviderDriverKind.make("codex"),
        status: "ready" as const,
        runtimeMode: this.options.runtimeMode,
        threadId: this.options.threadId,
        cwd: overrides?.cwd ?? this.options.cwd,
        ...((overrides?.model ?? this.options.model)
          ? { model: overrides?.model ?? this.options.model }
          : {}),
        createdAt: this.now,
        updatedAt: this.now,
      }),
  );

  public readonly sendTurnImpl = vi.fn(
    (_input: CodexSessionRuntimeSendTurnInput): Promise<ProviderTurnStartResult> =>
      Promise.resolve({
        threadId: this.options.threadId,
        turnId: asTurnId("turn-1"),
      }),
  );

  public readonly steerTurnImpl = vi.fn(
    (input: CodexSessionRuntimeSteerTurnInput): Promise<ProviderTurnStartResult> =>
      Promise.resolve({
        threadId: this.options.threadId,
        turnId: input.expectedTurnId,
      }),
  );

  public readonly startReviewImpl = vi.fn(
    (_input: CodexSessionRuntimeStartReviewInput): Promise<ProviderStartReviewResult> =>
      Promise.resolve({
        threadId: this.options.threadId,
        turnId: asTurnId("review-turn-1"),
        reviewThreadId: "provider-thread-1",
        delivery: "inline",
      }),
  );

  public readonly interruptTurnImpl = vi.fn((_turnId?: TurnId): Promise<void> =>
    Promise.resolve(undefined),
  );
  public readonly realtimeStartImpl = vi.fn(
    (_input?: CodexSessionRuntimeRealtimeStartInput): Promise<void> => Promise.resolve(undefined),
  );
  public readonly realtimeStopImpl = vi.fn((): Promise<void> => Promise.resolve(undefined));
  public readonly realtimeAppendAudioImpl = vi.fn((): Promise<void> => Promise.resolve(undefined));
  public readonly realtimeListVoicesImpl = vi.fn((): Promise<ProviderRealtimeVoicesList> =>
    Promise.resolve({
      v1: ["juniper"],
      v2: ["alloy"],
      defaultV1: "juniper",
      defaultV2: "alloy",
    }),
  );

  public readonly compactContextImpl = vi.fn((): Promise<void> => Promise.resolve(undefined));

  /** A sample's answer; the effect form lets a test hold one open. */
  public sampleThreadEffect: (input: {
    readonly expectedTurnId: string;
    readonly prompt: string;
    readonly effort?: string | undefined;
    readonly disableMcp?: boolean | undefined;
  }) => Effect.Effect<EffectCodexSchema.V2ThreadSampleResponse> = (input) =>
    Effect.succeed({ responseId: "sample-1", sourceTurnId: input.expectedTurnId, text: null });
  public readonly sampleThreadCalls: Array<{
    readonly expectedTurnId: string;
    readonly effort?: string | undefined;
    readonly disableMcp?: boolean | undefined;
  }> = [];

  public readonly listSkillsCalls: Array<{
    readonly cwds: ReadonlyArray<string>;
    readonly forceReload?: boolean | undefined;
  }> = [];
  public listSkillsImpl = vi.fn(
    (_input: {
      readonly cwds: ReadonlyArray<string>;
      readonly forceReload?: boolean | undefined;
    }): Promise<EffectCodexSchema.V2SkillsListResponse> => Promise.resolve({ data: [] }),
  );

  public goalState: CodexThreadGoal | null = null;

  public readonly setGoalImpl = vi.fn(
    (input: CodexSessionRuntimeSetGoalInput): Promise<CodexThreadGoal> => {
      const updated: CodexThreadGoal = {
        createdAt: this.goalState?.createdAt ?? 1_760_000_000_000,
        objective: input.objective ?? this.goalState?.objective ?? "default objective",
        status: input.status ?? this.goalState?.status ?? "active",
        threadId: "provider-thread-1",
        timeUsedSeconds: this.goalState?.timeUsedSeconds ?? 0,
        tokenBudget:
          input.tokenBudget !== undefined
            ? input.tokenBudget
            : (this.goalState?.tokenBudget ?? null),
        tokensUsed: this.goalState?.tokensUsed ?? 0,
        updatedAt: 1_760_000_000_000,
      };
      this.goalState = updated;
      return Promise.resolve(updated);
    },
  );

  public readonly clearGoalImpl = vi.fn((): Promise<void> => {
    this.goalState = null;
    return Promise.resolve(undefined);
  });

  public readonly readThreadImpl = vi.fn((): Promise<CodexThreadSnapshot> =>
    Promise.resolve({
      threadId: "provider-thread-1",
      turns: [],
    }),
  );

  public readonly readProviderThreadIdImpl = vi.fn(() => Promise.resolve("provider-thread-1"));

  public readonly readStoredThreadImpl = vi.fn(
    (providerThreadId: string): Promise<EffectCodexSchema.V2ThreadReadResponse["thread"]> =>
      Promise.resolve(
        makeStoredThread({ id: providerThreadId, parentThreadId: "provider-thread-1" }),
      ),
  );

  public readonly readStoredThreadMetadataImpl = vi.fn(
    (providerThreadId: string): Promise<EffectCodexSchema.V2ThreadReadResponse["thread"]> =>
      Promise.resolve(
        makeStoredThread({ id: providerThreadId, parentThreadId: "provider-thread-1" }),
      ),
  );

  public readonly readStoredThreadItemsImpl = vi.fn(
    (
      _input: EffectCodexSchema.V2ThreadItemsListParams,
    ): Promise<EffectCodexSchema.V2ThreadItemsListResponse> => Promise.resolve({ data: [] }),
  );

  public readonly startStoredThreadTurnImpl = vi.fn(
    (_providerThreadId: string, _text: string): Promise<EffectCodexSchema.V2TurnStartResponse> =>
      Promise.resolve({ turn: { id: "turn-direct-1", items: [], status: "inProgress" } }),
  );

  public readonly rollbackThreadImpl = vi.fn((_numTurns: number): Promise<CodexThreadSnapshot> =>
    Promise.resolve({
      threadId: "provider-thread-1",
      turns: [],
    }),
  );

  public readonly deleteThreadImpl = vi.fn((): Promise<void> => Promise.resolve(undefined));

  public readonly respondToRequestImpl = vi.fn(
    (_requestId: ApprovalRequestId, _decision: ProviderApprovalDecision): Promise<void> =>
      Promise.resolve(undefined),
  );

  public readonly respondToUserInputImpl = vi.fn(
    (_requestId: ApprovalRequestId, _answers: ProviderUserInputAnswers): Promise<void> =>
      Promise.resolve(undefined),
  );

  public readonly closeImpl = vi.fn(() => Promise.resolve(undefined));

  readonly options: CodexSessionRuntimeOptions;

  constructor(options: CodexSessionRuntimeOptions) {
    this.options = options;
  }

  initializeOnly() {
    return Effect.promise(() => this.initializeOnlyImpl());
  }

  start(overrides?: { readonly model?: string | undefined; readonly cwd?: string | undefined }) {
    return Effect.promise(() => this.startImpl(overrides));
  }

  getSession = Effect.promise(() => this.startImpl());
  supportsAudio = vi.fn((model?: string) =>
    Effect.succeed((model ?? this.options.model) === "gpt-6.3-astra"),
  );

  sendTurn(input: CodexSessionRuntimeSendTurnInput) {
    return Effect.promise(() => this.sendTurnImpl(input));
  }

  steerTurn(input: CodexSessionRuntimeSteerTurnInput) {
    return Effect.promise(() => this.steerTurnImpl(input));
  }

  startReview(input: CodexSessionRuntimeStartReviewInput) {
    return Effect.promise(() => this.startReviewImpl(input));
  }

  interruptTurn(turnId?: TurnId) {
    return Effect.promise(() => this.interruptTurnImpl(turnId));
  }

  realtimeStart = (input?: CodexSessionRuntimeRealtimeStartInput) =>
    Effect.promise(() => this.realtimeStartImpl(input));

  realtimeStop = Effect.promise(() => this.realtimeStopImpl());

  realtimeAppendAudio() {
    return Effect.promise(() => this.realtimeAppendAudioImpl());
  }

  realtimeListVoices = Effect.promise(() => this.realtimeListVoicesImpl());

  compactContext = Effect.promise(() => this.compactContextImpl());
  sampleThread = (input: {
    readonly expectedTurnId: string;
    readonly prompt: string;
    readonly effort?: string | undefined;
    readonly disableMcp?: boolean | undefined;
  }) =>
    Effect.suspend(() => {
      this.sampleThreadCalls.push({
        expectedTurnId: input.expectedTurnId,
        ...(input.effort !== undefined ? { effort: input.effort } : {}),
        ...(input.disableMcp !== undefined ? { disableMcp: input.disableMcp } : {}),
      });
      return this.sampleThreadEffect(input);
    });

  listSkills = (input: {
    readonly cwds: ReadonlyArray<string>;
    readonly forceReload?: boolean | undefined;
  }) =>
    Effect.suspend(() => {
      this.listSkillsCalls.push(input);
      return Effect.promise(() => this.listSkillsImpl(input));
    });

  public readThreadUsageImpl?: () => Promise<{
    readonly providerThreadId: string;
    readonly response: EffectCodexSchema.V2GetAccountTokenUsageResponse;
  }>;

  readThreadUsage = () =>
    this.readThreadUsageImpl
      ? Effect.promise(() => this.readThreadUsageImpl!())
      : Effect.succeed({
          providerThreadId: "provider-thread-1",
          response: { dailyUsageBuckets: [], summary: {}, threadUsage: null },
        });

  readMcpResource = () =>
    Effect.succeed<EffectCodexSchema.V2McpResourceReadResponse>({ contents: [] });

  callMcpTool = () =>
    Effect.succeed<EffectCodexSchema.V2McpServerToolCallResponse>({ content: [] });

  listMcpServerTools = () =>
    Effect.succeed<EffectCodexSchema.V2ListMcpServerStatusResponse>({ data: [] });

  public readonly renewSignInImpl = vi.fn((): Promise<void> => Promise.resolve(undefined));

  renewSignIn = Effect.promise(() => this.renewSignInImpl());

  public readonly reloadMcpServersImpl = vi.fn((): Promise<void> => Promise.resolve(undefined));

  reloadMcpServers = Effect.tryPromise({
    try: () => this.reloadMcpServersImpl(),
    catch: (cause) =>
      CodexErrors.CodexAppServerRequestError.internalError(
        cause instanceof Error ? cause.message : String(cause),
      ),
  });

  setGoal = (input: CodexSessionRuntimeSetGoalInput) =>
    Effect.promise(() => this.setGoalImpl(input));

  getGoal = Effect.sync(() => this.goalState);

  clearGoal = Effect.promise(() => this.clearGoalImpl());

  readThread = Effect.promise(() => this.readThreadImpl());

  readProviderThreadId = Effect.promise(() => this.readProviderThreadIdImpl());

  readStoredThread(providerThreadId: string) {
    return Effect.promise(() => this.readStoredThreadImpl(providerThreadId));
  }

  readStoredThreadMetadata(providerThreadId: string) {
    return Effect.promise(() => this.readStoredThreadMetadataImpl(providerThreadId));
  }

  readStoredThreadItems(input: EffectCodexSchema.V2ThreadItemsListParams) {
    return Effect.promise(() => this.readStoredThreadItemsImpl(input));
  }

  startStoredThreadTurn(providerThreadId: string, text: string) {
    return Effect.promise(() => this.startStoredThreadTurnImpl(providerThreadId, text));
  }

  rollbackThread(numTurns: number) {
    return Effect.promise(() => this.rollbackThreadImpl(numTurns));
  }

  deleteThread = Effect.promise(() => this.deleteThreadImpl());

  respondToRequest(requestId: ApprovalRequestId, decision: ProviderApprovalDecision) {
    return Effect.promise(() => this.respondToRequestImpl(requestId, decision));
  }

  respondToUserInput(requestId: ApprovalRequestId, answers: ProviderUserInputAnswers) {
    return Effect.promise(() => this.respondToUserInputImpl(requestId, answers));
  }

  get events() {
    return Stream.fromQueue(this.eventQueue);
  }

  close = Effect.promise(() => this.closeImpl());

  process?: TrackedAgentProcess;

  emit(event: ProviderEvent) {
    return Queue.offer(this.eventQueue, event).pipe(Effect.asVoid);
  }
}

function makeRuntimeFactory() {
  const runtimes: Array<FakeCodexRuntime> = [];
  const factory = vi.fn((options: CodexSessionRuntimeOptions) => {
    const runtime = new FakeCodexRuntime(options);
    runtimes.push(runtime);
    return Effect.succeed(runtime);
  });

  return {
    factory,
    get lastRuntime(): FakeCodexRuntime | undefined {
      return runtimes.at(-1);
    },
  };
}

function makeScopedRuntimeFactory(options?: {
  readonly failConstruction?: boolean;
  /** Its app server: closing the runtime stops it, as the real one's scope does. */
  readonly agent?: TestAgentProcess;
}) {
  const runtimes: Array<FakeCodexRuntime> = [];
  const releasedThreadIds: Array<ThreadId> = [];

  const factory = vi.fn((runtimeOptions: CodexSessionRuntimeOptions) =>
    Effect.gen(function* () {
      yield* Scope.Scope;
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          releasedThreadIds.push(runtimeOptions.threadId);
        }),
      );

      if (options?.failConstruction) {
        return yield* new CodexErrors.CodexAppServerSpawnError({
          command: `${runtimeOptions.binaryPath} app-server`,
          cause: new Error("runtime construction failed"),
        });
      }

      const runtime = new FakeCodexRuntime(runtimeOptions);
      const agent = options?.agent;
      if (agent !== undefined) {
        runtime.process = { pid: agent.pid, exited: agent.exited };
        runtime.closeImpl.mockImplementation(() =>
          Effect.runPromise(agent.stop).then(() => undefined),
        );
      }
      runtimes.push(runtime);
      return runtime;
    }),
  );

  return {
    factory,
    releasedThreadIds,
    get lastRuntime(): FakeCodexRuntime | undefined {
      return runtimes.at(-1);
    },
  };
}

const providerSessionDirectoryTestLayer = Layer.succeed(ProviderSessionDirectory, {
  upsert: () => Effect.void,
  getProvider: () =>
    Effect.die(new Error("ProviderSessionDirectory.getProvider is not used in test")),
  getBinding: () => Effect.succeed(Option.none()),
  listThreadIds: () => Effect.succeed([]),
  listBindings: () => Effect.succeed([]),
  deleteBinding: () => Effect.void,
  patchIfSession: () => Effect.succeed(false),
});

const validationRuntimeFactory = makeRuntimeFactory();
const validationLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: validationRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

validationLayer("CodexAdapterLive validation", (it) => {
  it.effect("returns validation error for non-codex provider on startSession", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const result = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("claudeAgent"),
          threadId: asThreadId("thread-1"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.deepStrictEqual(
        result.failure,
        new ProviderAdapterValidationError({
          provider: ProviderDriverKind.make("codex"),
          operation: "startSession",
          issue: "Expected provider 'codex' but received 'claudeAgent'.",
        }),
      );
      assert.equal(validationRuntimeFactory.factory.mock.calls.length, 0);
    }),
  );
  it.effect("keeps the live Codex session when a required resume lacks a usable thread ID", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-invalid-resume");
      yield* adapter.startSession({ threadId, runtimeMode: "full-access" });
      const originalRuntime = validationRuntimeFactory.lastRuntime;
      assert.ok(originalRuntime);
      validationRuntimeFactory.factory.mockClear();
      for (const resumeCursor of [undefined, {}, { threadId: 7 }, { threadId: "  " }]) {
        const result = yield* adapter
          .startSession({
            threadId,
            runtimeMode: "full-access",
            resumePolicy: "required",
            resumeCursor,
          })
          .pipe(Effect.result);
        assert.equal(result._tag, "Failure");
        assert.ok(isProviderAdapterValidationError(result.failure));
        assert.equal(yield* adapter.hasSession(threadId), true);
      }
      assert.equal(originalRuntime.closeImpl.mock.calls.length, 0);
      assert.equal(validationRuntimeFactory.factory.mock.calls.length, 0);
    }),
  );
  it.effect("passes a required Codex resume to the runtime with its original cursor", () =>
    Effect.gen(function* () {
      validationRuntimeFactory.factory.mockClear();
      const adapter = yield* CodexAdapter;
      const resumeCursor = { threadId: "native-thread", rolloutPath: "/tmp/moved/rollout.jsonl" };
      yield* adapter.startSession({
        threadId: asThreadId("thread-valid-resume"),
        runtimeMode: "full-access",
        resumePolicy: "required",
        resumeCursor,
      });
      const input = validationRuntimeFactory.factory.mock.calls[0]?.[0];
      assert.deepStrictEqual(input?.resumeCursor, resumeCursor);
      assert.equal(input?.resumeRequired, true);
    }),
  );
  it.effect("maps codex model options before starting a session", () =>
    Effect.gen(function* () {
      validationRuntimeFactory.factory.mockClear();
      const adapter = yield* CodexAdapter;

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
          { id: "serviceTier", value: "priority" },
        ]),
        runtimeMode: "full-access",
      });

      assert.deepStrictEqual(validationRuntimeFactory.factory.mock.calls[0]?.[0], {
        binaryPath: "codex",
        cwd: process.cwd(),
        model: "gpt-5.3-codex",
        providerInstanceId: ProviderInstanceId.make("codex"),
        // Carried so the thread can be told where to reach the browser tools.
        serverPort: 0,
        serviceTier: "priority",
        threadId: asThreadId("thread-1"),
        runtimeMode: "full-access",
      });
    }),
  );
  it.effect("starts an independent review fresh, whatever conversation it is offered", () =>
    Effect.gen(function* () {
      validationRuntimeFactory.factory.mockClear();
      const adapter = yield* CodexAdapter;

      const { tracer, decisions } = traceStandbyDecisions();
      yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-review"),
          runtimeMode: "full-access",
          lockdown: "side-review",
          roomTools: true,
          projectInstructions: "Use vp for repo scripts.",
          forkFrom: { providerThreadId: "reviewer-own-thread" },
        })
        .pipe(Effect.withTracer(tracer));
      assert.deepEqual(decisions(), [["ineligible", "side_answer"]]);

      const options = validationRuntimeFactory.factory.mock.calls[0]?.[0];
      assert.equal(options?.lockdown?.kind, "review");
      assert.equal(options?.lockdown?.rolloutPath, undefined);
      assert.equal(options?.forkFrom, undefined);
      assert.equal(options?.roomTools, true);
      assert.equal(options?.projectInstructions, "Use vp for repo scripts.");
      const config = fs.readFileSync(path.join(options!.homePath!, "config.toml"), "utf8");
      assert.ok(config.includes("project_doc_max_bytes = 0"));
      assert.ok(config.includes('enabled_tools = ["room_diff"]'));
      yield* adapter.stopSession(asThreadId("thread-review"));
      fs.rmSync(options!.homePath!, { recursive: true, force: true });
    }),
  );
});

const transcriptRuntimeFactory = makeRuntimeFactory();
const transcriptLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: transcriptRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

transcriptLayer("CodexAdapterLive subagent transcripts", (it) => {
  it.effect("reads a descendant Codex thread through the adapter boundary", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-transcript-success");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const runtime = transcriptRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.readStoredThreadImpl.mockImplementation((providerThreadId: string) =>
        Promise.resolve(
          makeStoredThread({
            id: providerThreadId,
            parentThreadId: "provider-thread-1",
            startedAt: 1_769_947_200,
            canAcceptDirectInput: false,
            items: [
              {
                id: "assistant-child-1",
                type: "agentMessage",
                phase: "final_answer",
                text: "Child result",
              },
            ],
          }),
        ),
      );

      const readSubagentTranscript = adapter.readSubagentTranscript;
      assert.ok(readSubagentTranscript);
      const result = yield* readSubagentTranscript(threadId, {
        threadId,
        agentId: "child-provider-thread",
      });

      assert.deepStrictEqual(result, {
        entries: [
          {
            role: "assistant",
            text: "Child result",
            at: "2026-02-01T12:00:00.000Z",
            toolUses: [],
          },
        ],
        truncated: false,
        agent: { id: "child-provider-thread", directInput: "parentOnly" },
        offset: 0,
        totalEntries: 1,
      });
      assert.deepStrictEqual(
        runtime.readStoredThreadImpl.mock.calls.map(([id]) => id),
        ["child-provider-thread"],
      );
      assert.deepStrictEqual(
        runtime.readStoredThreadMetadataImpl.mock.calls.map(([id]) => id),
        ["child-provider-thread"],
      );
    }),
  );

  it.effect("uses bounded Codex cursor pages for the newest transcript entries", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-transcript-paginated");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const runtime = transcriptRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.readStoredThreadMetadataImpl.mockImplementation((providerThreadId: string) =>
        Promise.resolve(
          makeStoredThread({
            id: providerThreadId,
            parentThreadId: "provider-thread-1",
            historyMode: "paginated",
            canAcceptDirectInput: true,
          }),
        ),
      );
      runtime.readStoredThreadItemsImpl.mockImplementation((input) =>
        Promise.resolve(
          input.cursor === "page-2"
            ? ({
                data: [
                  {
                    turnId: "child-turn",
                    item: {
                      id: "child-user-1",
                      type: "userMessage",
                      content: [
                        { type: "text", text: "Earlier instruction" },
                        {
                          type: "image",
                          imageRef: { index: 0, itemId: "child-user-1", turnId: "child-turn" },
                        },
                      ],
                    },
                  },
                ],
                nextCursor: "page-3",
              } satisfies EffectCodexSchema.V2ThreadItemsListResponse)
            : ({
                data: [
                  {
                    turnId: "child-turn",
                    item: { id: "child-answer-1", type: "agentMessage", text: "Latest answer" },
                  },
                  {
                    turnId: "child-turn",
                    item: { id: "empty-reasoning", type: "reasoning", summary: [] },
                  },
                ],
                nextCursor: "page-2",
              } satisfies EffectCodexSchema.V2ThreadItemsListResponse),
        ),
      );

      const readSubagentTranscript = adapter.readSubagentTranscript;
      assert.ok(readSubagentTranscript);
      const result = yield* readSubagentTranscript(threadId, {
        threadId,
        agentId: "child-provider-thread",
        limit: 2,
        fromEnd: true,
      });

      assert.deepStrictEqual(result, {
        entries: [
          {
            id: "child-user-1",
            role: "user",
            text: "Earlier instruction\n[image]",
            toolUses: [],
          },
          {
            id: "child-answer-1",
            role: "assistant",
            text: "Latest answer",
            toolUses: [],
          },
        ],
        truncated: true,
        agent: { id: "child-provider-thread", spawnDepth: 1, directInput: "available" },
        nextCursor: "page-3",
      });
      assert.equal(runtime.readStoredThreadImpl.mock.calls.length, 0);
      assert.deepStrictEqual(runtime.readStoredThreadItemsImpl.mock.calls, [
        [
          {
            threadId: "child-provider-thread",
            deferImages: true,
            sortDirection: "desc",
            limit: 2,
          },
        ],
        [
          {
            threadId: "child-provider-thread",
            deferImages: true,
            sortDirection: "desc",
            limit: 1,
            cursor: "page-2",
          },
        ],
      ]);
    }),
  );

  it.effect("reads the newest legacy transcript entries from stored turns", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-transcript-legacy-newest");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const runtime = transcriptRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.readStoredThreadImpl.mockImplementation((providerThreadId: string) =>
        Promise.resolve(
          makeStoredThread({
            id: providerThreadId,
            parentThreadId: "provider-thread-1",
            canAcceptDirectInput: null,
            items: [
              {
                id: "child-user-1",
                type: "userMessage",
                content: [{ type: "text", text: "Task" }],
              },
              { id: "child-answer-1", type: "agentMessage", text: "Latest answer" },
            ],
          }),
        ),
      );

      const readSubagentTranscript = adapter.readSubagentTranscript;
      assert.ok(readSubagentTranscript);
      const result = yield* readSubagentTranscript(threadId, {
        threadId,
        agentId: "child-provider-thread",
        limit: 1,
        fromEnd: true,
      });

      assert.deepStrictEqual(result, {
        entries: [
          {
            role: "assistant",
            text: "Latest answer",
            toolUses: [],
          },
        ],
        truncated: true,
        agent: { id: "child-provider-thread", directInput: "unknown" },
        offset: 1,
        totalEntries: 2,
      });
      assert.deepStrictEqual(runtime.readStoredThreadImpl.mock.calls, [["child-provider-thread"]]);
      assert.equal(runtime.readStoredThreadItemsImpl.mock.calls.length, 0);
    }),
  );

  it.effect("rejects a provider thread outside the active root ancestry", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-transcript-rejected");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const runtime = transcriptRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.readStoredThreadMetadataImpl.mockImplementation((providerThreadId: string) =>
        Promise.resolve(
          makeStoredThread({
            id: providerThreadId,
            parentThreadId: "outside-root",
          }),
        ),
      );

      const readSubagentTranscript = adapter.readSubagentTranscript;
      assert.ok(readSubagentTranscript);
      const result = yield* readSubagentTranscript(threadId, {
        threadId,
        agentId: "unrelated-provider-thread",
      }).pipe(Effect.result);

      assert.equal(result?._tag, "Failure");
      assert.ok(result?._tag === "Failure");
      assert.ok(isProviderAdapterRequestError(result.failure));
      assert.match(result.failure.detail, /not a subagent of this conversation/);
    }),
  );

  it.effect("starts a turn on an authorized subagent thread for direct input", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-direct-input");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const runtime = transcriptRuntimeFactory.lastRuntime;
      assert.ok(runtime);

      const sendSubagentInput = adapter.sendSubagentInput;
      assert.ok(sendSubagentInput);
      const result = yield* sendSubagentInput(threadId, {
        threadId,
        agentId: "child-provider-thread",
        text: "Focus on the router first.",
      });
      assert.deepStrictEqual(result, { turnId: "turn-direct-1" });
      assert.deepStrictEqual(runtime.startStoredThreadTurnImpl.mock.calls, [
        ["child-provider-thread", "Focus on the router first."],
      ]);

      // A child the app-server says cannot take input is refused before any turn starts.
      runtime.readStoredThreadMetadataImpl.mockImplementation((providerThreadId: string) =>
        Promise.resolve({
          ...makeStoredThread({ id: providerThreadId, parentThreadId: "provider-thread-1" }),
          canAcceptDirectInput: false,
        }),
      );
      const refused = yield* sendSubagentInput(threadId, {
        threadId,
        agentId: "child-provider-thread",
        text: "Anyone there?",
      }).pipe(Effect.result);
      assert.ok(refused._tag === "Failure");
      assert.ok(isProviderAdapterRequestError(refused.failure));
      assert.equal(refused.failure.code, "subagent_input_parent_only");
      assert.match(refused.failure.detail, /only accepts messages from its parent/);
      assert.equal(runtime.startStoredThreadTurnImpl.mock.calls.length, 1);
    }),
  );
});

const sessionRuntimeFactory = makeRuntimeFactory();
const sessionErrorLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: sessionRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

sessionErrorLayer("CodexAdapterLive session errors", (it) => {
  it.effect("maps missing adapter sessions to ProviderAdapterSessionNotFoundError", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const result = yield* adapter
        .sendTurn({
          threadId: asThreadId("sess-missing"),
          input: "hello",
          attachments: [],
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(result.failure._tag, "ProviderAdapterSessionNotFoundError");
      assert.equal(result.failure.provider, "codex");
      assert.equal(result.failure.threadId, "sess-missing");
    }),
  );

  it.effect("maps codex model options before sending a turn", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-missing"),
        runtimeMode: "full-access",
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-missing"),
          messageId: asMessageId("message-codex-options"),
          input: "hello",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex", [
            { id: "reasoningEffort", value: "high" },
            { id: "serviceTier", value: "priority" },
          ]),
          skills: [
            {
              name: "review",
              path: "/tmp/project/.codex/skills/review/SKILL.md",
            },
          ],
          attachments: [],
        }),
      );

      assert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        clientUserMessageId: "message-codex-options",
        input: "hello",
        model: "gpt-5.3-codex",
        effort: "high",
        serviceTier: "priority",
        skills: [
          {
            type: "skill",
            name: "review",
            path: "/tmp/project/.codex/skills/review/SKILL.md",
          },
        ],
      });
    }),
  );

  it.effect("sends file attachments as staged-path text notes", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const { attachmentsDir } = yield* ServerConfig;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-missing"),
        runtimeMode: "full-access",
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      const attachment = {
        type: "file" as const,
        kind: "pdf" as const,
        id: "sess-missing-12345678-1234-1234-1234-123456789abc",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 13,
      };
      const attachmentPath = path.join(attachmentsDir, attachmentRelativePath(attachment));
      fs.mkdirSync(path.dirname(attachmentPath), { recursive: true });
      fs.writeFileSync(attachmentPath, "%PDF-1.4 fake");
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => fs.rmSync(attachmentPath, { force: true })),
      );

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-missing"),
          input: "Summarize this file.",
          attachments: [attachment],
        }),
      );

      const sentInput = runtime.sendTurnImpl.mock.calls[0]?.[0];
      assert.ok(sentInput);
      assert.equal(sentInput.input, "Summarize this file.");
      assert.equal(sentInput.attachments?.length, 1);
      const note = sentInput.attachments?.[0];
      assert.equal(note?.type, "text");
      assert.ok(note?.type === "text" && note.text.includes('"report.pdf"'));
      assert.ok(note?.type === "text" && note.text.includes(attachmentPath));
      assert.ok(note?.type === "text" && note.text.includes("PDF"));
    }),
  );

  it.effect("sends supported audio on start and steer and keeps other files as path notes", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const { attachmentsDir } = yield* ServerConfig;
      const threadId = asThreadId("sess-audio");
      const modelSelection = createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-6.3-astra",
      );
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
        modelSelection,
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      const attachments = (
        [
          ["voice.WAV", "audio/x-wav"],
          ["music.mp3", "application/octet-stream"],
          ["recording.m4a", "audio/mp4"],
          ["sound.webm", "audio/webm"],
          ["tone.ogg", "audio/ogg"],
          ["movie.webm", "video/webm"],
          ["archive.flac", "audio/flac"],
        ] as const
      ).map(([name, mimeType], index) => ({
        type: "file" as const,
        kind: "other" as const,
        id: `sess-audio-12345678-1234-1234-1234-123456789ab${index}`,
        name,
        mimeType,
        sizeBytes: 1,
      }));
      const paths = attachments.map((file) =>
        path.join(attachmentsDir, attachmentRelativePath(file)),
      );
      fs.mkdirSync(attachmentsDir, { recursive: true });
      for (const file of paths) {
        fs.writeFileSync(file, Buffer.of(0));
        yield* Effect.addFinalizer(() => Effect.sync(() => fs.rmSync(file, { force: true })));
      }
      const turn = yield* adapter.sendTurn({
        threadId,
        input: "Listen",
        modelSelection,
        attachments,
      });
      yield* adapter.steerTurn!({
        threadId,
        expectedTurnId: turn.turnId,
        input: "Again",
        attachments,
      });
      for (const call of [
        runtime.sendTurnImpl.mock.calls[0],
        runtime.steerTurnImpl.mock.calls[0],
      ]) {
        const items = call?.[0].attachments;
        assert.deepStrictEqual(
          items?.slice(0, 5),
          paths.slice(0, 5).map((path) => ({ type: "localAudio", path })),
        );
        assert.deepStrictEqual(
          items?.slice(5).map((item) => item.type),
          ["text", "text"],
        );
      }
      assert.deepStrictEqual(runtime.supportsAudio.mock.calls, [["gpt-6.3-astra"], [undefined]]);

      yield* adapter.sendTurn({
        threadId,
        input: "Open the file",
        attachments: attachments.slice(0, 1),
        modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6.2-sol"),
      });
      const note = runtime.sendTurnImpl.mock.calls[1]?.[0].attachments?.[0];
      assert.ok(note?.type === "text" && note.text.includes(paths[0]!));
    }),
  );

  it.effect("keeps legacy fastMode selections working for Codex turns", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-legacy-fast"),
        runtimeMode: "full-access",
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-legacy-fast"),
          input: "hello",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "fastMode", value: true },
          ]),
          attachments: [],
        }),
      );

      assert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: "hello",
        model: "gpt-5.4",
        serviceTier: "fast",
      });

      runtime.sendTurnImpl.mockClear();
      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-legacy-fast"),
          input: "standard again",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "fastMode", value: false },
          ]),
          attachments: [],
        }),
      );
      assert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: "standard again",
        model: "gpt-5.4",
        serviceTier: null,
      });

      runtime.sendTurnImpl.mockClear();
      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-legacy-fast"),
          input: "explicit default tier",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "serviceTier", value: "default" },
          ]),
          attachments: [],
        }),
      );
      assert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: "explicit default tier",
        model: "gpt-5.4",
        serviceTier: null,
      });
    }),
  );

  it.effect("retains a cross-driver context seed when the first send fails", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("sess-seed-retry");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
        contextSeed: {
          version: 1,
          fromProvider: ProviderDriverKind.make("claudeAgent"),
          entries: [{ kind: "message", role: "user", text: "prior context" }],
        },
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.sendTurnImpl.mockRejectedValueOnce(new Error("send failed"));

      const firstExit = yield* adapter
        .sendTurn({
          threadId,
          input: "retry me",
          attachments: [],
        })
        .pipe(Effect.exit);
      assert.equal(Exit.isFailure(firstExit), true);

      runtime.sendTurnImpl.mockResolvedValueOnce({
        threadId,
        turnId: asTurnId("turn-2"),
      });
      yield* adapter.sendTurn({
        threadId,
        input: "retry me",
        attachments: [],
      });

      const retriedInput = runtime.sendTurnImpl.mock.calls[1]?.[0]?.input ?? "";
      assert.match(retriedInput, /This conversation was started/);
      assert.match(retriedInput, /prior context/);
      assert.match(retriedInput, /retry me/);
    }),
  );

  it.effect("deletes the provider Codex thread and closes the runtime", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("sess-delete-provider-thread");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const runtime = sessionRuntimeFactory.lastRuntime;
      assert.ok(runtime);

      assert.ok(adapter.deleteThread);
      yield* adapter.deleteThread(threadId);

      assert.equal(runtime.deleteThreadImpl.mock.calls.length, 1);
      assert.equal(runtime.closeImpl.mock.calls.length, 1);
      assert.equal(yield* adapter.hasSession(threadId), false);
    }),
  );

  it.effect("maps codex model options for the adapter's bound custom instance id", () => {
    const customInstanceId = ProviderInstanceId.make("codex_personal");
    const customRuntimeFactory = makeRuntimeFactory();
    const customLayer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        const codexConfig = decodeCodexSettings({});
        return yield* makeCodexAdapter(codexConfig, {
          instanceId: customInstanceId,
          makeRuntime: customRuntimeFactory.factory,
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("sess-custom-instance"),
        runtimeMode: "full-access",
      });
      const runtime = customRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      runtime.sendTurnImpl.mockClear();

      yield* Effect.ignore(
        adapter.sendTurn({
          threadId: asThreadId("sess-custom-instance"),
          input: "hello",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("codex_personal"),
            "gpt-5.3-codex",
            [
              { id: "reasoningEffort", value: "high" },
              { id: "serviceTier", value: "priority" },
            ],
          ),
          attachments: [],
        }),
      );

      assert.deepStrictEqual(runtime.sendTurnImpl.mock.calls[0]?.[0], {
        input: "hello",
        model: "gpt-5.3-codex",
        effort: "high",
        serviceTier: "priority",
      });
    }).pipe(Effect.provide(customLayer));
  });

  it.effect(
    "suggests the next message after a turn whose reply waits for a person, and only then",
    () => {
      const suggestionsRuntimeFactory = makeRuntimeFactory();
      let suggestionsOn = true;
      const suggestionsLayer = Layer.effect(
        CodexAdapter,
        makeCodexAdapter(decodeCodexSettings({}), {
          makeRuntime: suggestionsRuntimeFactory.factory,
          promptSuggestions: {
            shouldSuggest: Effect.sync(() => suggestionsOn),
            effortFor: (model) => Effect.succeed(model === "gpt-test" ? "low" : undefined),
          },
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const threadId = asThreadId("thread-suggestions");

      return Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          runtimeMode: "full-access",
        });
        const runtime = suggestionsRuntimeFactory.lastRuntime;
        assert.ok(runtime);
        const send = (turnId: string, suggestNextMessage: boolean, ready = true) =>
          Effect.gen(function* () {
            runtime.sendTurnImpl.mockResolvedValueOnce({ threadId, turnId: asTurnId(turnId) });
            yield* adapter.sendTurn({
              threadId,
              input: "Next step?",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-test"),
              attachments: [],
              ...(suggestNextMessage
                ? { suggestNextMessage: true, suggestionReady: Effect.succeed(ready) }
                : {}),
            });
          });
        const turnEvent = (method: "turn/started" | "turn/completed", turnId: string) =>
          runtime.emit({
            id: asEventId(`evt-${method}-${turnId}`),
            kind: "notification",
            provider: ProviderDriverKind.make("codex"),
            createdAt: "2026-11-06T00:00:00.000Z",
            method,
            threadId,
            turnId: asTurnId(turnId),
            payload: {
              threadId: "provider-thread-suggestions",
              turn: { id: turnId, items: [], status: "completed" },
            },
          } satisfies ProviderEvent);
        // Lets the session's event loop take what was emitted.
        const settle = Effect.forEach(Array.from({ length: 50 }), () => Effect.yieldNow, {
          discard: true,
        });

        runtime.sampleThreadEffect = (input) =>
          Effect.succeed({
            responseId: "sample-1",
            sourceTurnId: input.expectedTurnId,
            text: '"Run the tests."',
          });
        const suggestion = yield* Stream.runHead(
          adapter.streamEvents.pipe(
            Stream.filter((event) => event.type === "turn.prompt-suggestion.updated"),
          ),
        ).pipe(Effect.forkChild);
        yield* send("turn-person", true);
        yield* turnEvent("turn/completed", "turn-person");
        const suggested = yield* Fiber.join(suggestion);
        assert.equal(suggested._tag, "Some");
        if (
          suggested._tag === "Some" &&
          suggested.value.type === "turn.prompt-suggestion.updated"
        ) {
          assert.equal(suggested.value.turnId, "turn-person");
          assert.equal(suggested.value.payload.suggestion, "Run the tests.");
        }
        assert.deepStrictEqual(runtime.sampleThreadCalls, [
          { expectedTurnId: "turn-person", effort: "low", disableMcp: true },
        ]);

        // Another agent asked: nobody is about to type.
        yield* send("turn-agent", false);
        yield* turnEvent("turn/completed", "turn-agent");
        yield* settle;
        assert.equal(runtime.sampleThreadCalls.length, 1);

        yield* send("turn-queued", true, false);
        yield* turnEvent("turn/completed", "turn-queued");
        yield* settle;
        assert.equal(runtime.sampleThreadCalls.length, 1);

        // A turn that starts stops the suggestion still being made, at Codex too.
        let abandoned = false;
        runtime.sampleThreadEffect = () =>
          Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                abandoned = true;
              }),
            ),
          );
        yield* send("turn-slow", true);
        yield* turnEvent("turn/completed", "turn-slow");
        yield* settle;
        assert.equal(runtime.sampleThreadCalls.length, 2);
        yield* turnEvent("turn/started", "turn-goal");
        yield* settle;
        assert.equal(abandoned, true);

        // A turn quicker than its own start reply still gets one.
        runtime.sampleThreadEffect = (input) =>
          Effect.succeed({ responseId: "s", sourceTurnId: input.expectedTurnId, text: "Ship it." });
        runtime.sendTurnImpl.mockImplementationOnce(async () => {
          await Effect.runPromise(turnEvent("turn/completed", "turn-quick"));
          await new Promise((resolve) => setTimeout(resolve, 20));
          return { threadId, turnId: asTurnId("turn-quick") };
        });
        yield* adapter.sendTurn({
          threadId,
          input: "Quick one",
          attachments: [],
          suggestNextMessage: true,
        });
        yield* settle;
        assert.deepStrictEqual(runtime.sampleThreadCalls.at(-1), {
          expectedTurnId: "turn-quick",
          disableMcp: true,
        });

        // A review the user ran.
        runtime.startReviewImpl.mockResolvedValueOnce({
          threadId,
          turnId: asTurnId("turn-review"),
          reviewThreadId: "provider-thread-suggestions",
          delivery: "inline",
        });
        yield* adapter.startReview!({
          threadId,
          target: { type: "uncommittedChanges" },
          suggestionReady: Effect.succeed(true),
        });
        yield* turnEvent("turn/completed", "turn-review");
        yield* settle;
        assert.equal(runtime.sampleThreadCalls.at(-1)?.expectedTurnId, "turn-review");

        // Switched off: no sample at all.
        suggestionsOn = false;
        yield* send("turn-off", true);
        yield* turnEvent("turn/completed", "turn-off");
        yield* settle;
        assert.equal(runtime.sampleThreadCalls.length, 4);
      }).pipe(Effect.provide(suggestionsLayer));
    },
  );

  it.effect("a workspace switch stops running sessions and holds new ones off until done", () => {
    const gate = makeLaunchGate();
    const gatedRuntimeFactory = makeRuntimeFactory();
    const gatedLayer = Layer.effect(
      CodexAdapter,
      makeCodexAdapter(decodeCodexSettings({}), {
        makeRuntime: gatedRuntimeFactory.factory,
        launchGate: gate,
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );
    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const start = (threadId: string) =>
        adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId(threadId),
          runtimeMode: "full-access",
        });
      yield* start("sess-before-switch");

      const during = yield* withLaunchGateClosed(
        gate,
        {
          whenAlreadyClosed: () => "already switching",
          whenStillHeld: () => "still running",
          stop: adapter.stopAll().pipe(Effect.ignore),
        },
        Effect.gen(function* () {
          const running = yield* adapter.hasSession(asThreadId("sess-before-switch"));
          const refused = yield* Effect.flip(start("sess-during-switch"));
          return { running, refused };
        }),
      );
      assert.equal(during.running, false);
      assert.match(during.refused.message, /switching workspace/);
      assert.equal(gatedRuntimeFactory.factory.mock.calls.length, 1);

      yield* start("sess-after-switch");
      assert.equal(yield* adapter.hasSession(asThreadId("sess-after-switch")), true);
    }).pipe(Effect.provide(gatedLayer));
  });

  it.effect("has the working Codex session renew a side answer's refused sign-in", () => {
    const signInHome = fs.mkdtempSync(path.join(os.tmpdir(), "codex-renew-owner-"));
    const token = (label: string) =>
      `x.${Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600, label })).toString("base64url")}.y`;
    const writeToken = (accessToken: string) =>
      fs.writeFileSync(
        path.join(signInHome, "auth.json"),
        JSON.stringify({ tokens: { access_token: accessToken, account_id: "acct" } }),
      );
    const refused = token("refused");
    const renewed = token("renewed");
    writeToken(refused);
    const factory = makeRuntimeFactory();
    const layer = Layer.effect(
      CodexAdapter,
      Effect.gen(function* () {
        return yield* makeCodexAdapter(decodeCodexSettings({ homePath: signInHome }), {
          makeRuntime: factory.factory,
        });
      }),
    ).pipe(
      Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
      Layer.provideMerge(ServerSettingsService.layerTest()),
      Layer.provideMerge(providerSessionDirectoryTestLayer),
      Layer.provideMerge(NodeServices.layer),
    );

    return Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const start = (threadId: string, lockdown?: "side-answer") =>
        adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId(threadId),
          runtimeMode: "full-access",
          ...(lockdown !== undefined ? { lockdown } : {}),
        });
      // Opened first and idle, then one that is working.
      yield* start("sess-idle");
      const idle = factory.lastRuntime!;
      yield* start("sess-working");
      const working = factory.lastRuntime!;
      const workingSession = yield* working.getSession;
      working.getSession = Effect.succeed({ ...workingSession, status: "running" });
      working.renewSignInImpl.mockImplementation(async () => writeToken(renewed));

      yield* start("sess-side", "side-answer");
      const sideOptions = factory.factory.mock.calls.at(-1)?.[0];
      assert.ok(sideOptions?.lockdown);
      const signIn = yield* sideOptions.lockdown.signIn({ rejectedAccessToken: refused });

      assert.equal(signIn.kind === "chatgpt" ? signIn.accessToken : undefined, renewed);
      assert.equal(working.renewSignInImpl.mock.calls.length, 1);
      assert.equal(idle.renewSignInImpl.mock.calls.length, 0);
    }).pipe(
      Effect.provide(layer),
      Effect.ensuring(
        Effect.sync(() => {
          fs.rmSync(signInHome, { recursive: true, force: true });
          // The real runtime removes its side home when it closes; this fake does not.
          const sideHome = factory.factory.mock.calls.at(-1)?.[0].homePath;
          if (sideHome?.includes("threadlines-side-")) {
            fs.rmSync(sideHome, { recursive: true, force: true });
          }
        }),
      ),
    );
  });
});

const lifecycleRuntimeFactory = makeRuntimeFactory();
const lifecycleLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: lifecycleRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

function startLifecycleRuntime(model?: string) {
  return Effect.gen(function* () {
    const adapter = yield* CodexAdapter;
    yield* adapter.startSession({
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      ...(model
        ? { modelSelection: createModelSelection(ProviderInstanceId.make("codex"), model) }
        : {}),
      runtimeMode: "full-access",
    });
    const runtime = lifecycleRuntimeFactory.lastRuntime;
    assert.ok(runtime);
    return { adapter, runtime };
  });
}

lifecycleLayer("CodexAdapterLive lifecycle", (it) => {
  it.effect("keeps consuming runtime events after the session-start fiber completes", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-session-lifetime");
      const startupFiber = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.forkChild);
      yield* Fiber.join(startupFiber);

      const runtime = lifecycleRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      const eventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-after-session-start"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-07-10T00:00:00.000Z",
        method: "turn/completed",
        threadId,
        turnId: asTurnId("turn-after-session-start"),
        payload: {
          threadId: "provider-thread-session-lifetime",
          turn: {
            id: "turn-after-session-start",
            items: [],
            status: "interrupted",
          },
        },
      } satisfies ProviderEvent);

      const event = yield* Fiber.join(eventFiber).pipe(Effect.timeout("1 second"));
      assert.equal(event._tag, "Some");
      if (event._tag === "Some") {
        assert.equal(event.value.type, "turn.completed");
        assert.equal(event.value.turnId, "turn-after-session-start");
      }
    }),
  );

  it.effect("ends the turn and removes the session when the codex child exits unexpectedly", () =>
    Effect.gen(function* () {
      const adapter = yield* CodexAdapter;
      const threadId = asThreadId("thread-dead-child");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      const runtime = lifecycleRuntimeFactory.lastRuntime;
      assert.ok(runtime);
      assert.equal(yield* adapter.hasSession(threadId), true);
      const eventsFiber = yield* adapter.streamEvents.pipe(
        Stream.filter(
          (event) => event.type === "turn.completed" || event.type === "session.exited",
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkChild,
      );

      yield* runtime.emit({
        id: asEventId("evt-turn-started"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-07-10T00:00:00.000Z",
        method: "turn/started",
        threadId,
        turnId: asTurnId("turn-dead-child"),
        payload: {
          threadId: "provider-thread-1",
          turn: { id: "turn-dead-child", status: "inProgress", items: [] },
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-child-died"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-07-10T00:00:00.000Z",
        method: "session/exited",
        threadId,
        payload: {
          message: "Codex App Server exited with code 1.",
        },
      } satisfies ProviderEvent);

      const [turnEnd, exit] = Array.from(
        yield* Fiber.join(eventsFiber).pipe(Effect.timeout("1 second")),
      );
      // The turn ends as failed, which the chat shows with Retry.
      assert.equal(turnEnd?.type, "turn.completed");
      assert.equal(turnEnd?.turnId, "turn-dead-child");
      if (turnEnd?.type === "turn.completed") {
        assert.equal(turnEnd.payload.state, "failed");
        assert.equal(
          turnEnd.payload.errorMessage,
          "Codex stopped before it finished. Try again to restart it.",
        );
      }
      assert.equal(exit?.type, "session.exited");

      // Cleanup runs just after the exit event is offered downstream.
      let stillHasSession = true;
      for (let attempt = 0; attempt < 100 && stillHasSession; attempt += 1) {
        yield* Effect.yieldNow;
        stillHasSession = yield* adapter.hasSession(threadId);
      }
      assert.equal(stillHasSession, false);
    }),
  );

  it.effect("maps thread goal notifications into goal runtime events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const goalEventFiber = yield* Stream.runHead(
        adapter.streamEvents.pipe(Stream.filter((event) => event.type === "goal.updated")),
      ).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-goal-updated"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-07-10T00:00:00.000Z",
        method: "thread/goal/updated",
        threadId: asThreadId("thread-1"),
        payload: {
          threadId: "provider-thread-1",
          goal: {
            // Mixed epoch units on purpose: seconds and milliseconds both
            // normalize to the same ISO timeline.
            createdAt: 1_760_000_000,
            objective: "Ship goal support",
            status: "active",
            threadId: "provider-thread-1",
            timeUsedSeconds: 42,
            tokenBudget: 5_000_000,
            tokensUsed: 1_200_000,
            updatedAt: 1_760_000_400_000,
          },
        },
      } satisfies ProviderEvent);

      const goalEvent = yield* Fiber.join(goalEventFiber).pipe(Effect.timeout("1 second"));
      assert.equal(goalEvent._tag, "Some");
      if (goalEvent._tag === "Some" && goalEvent.value.type === "goal.updated") {
        assert.deepEqual(goalEvent.value.payload.goal, {
          objective: "Ship goal support",
          status: "active",
          tokenBudget: 5_000_000,
          tokensUsed: 1_200_000,
          timeUsedSeconds: 42,
          createdAt: new Date(1_760_000_000_000).toISOString(),
          updatedAt: new Date(1_760_000_400_000).toISOString(),
        });
      }
    }),
  );

  it.effect("sets and clears a thread goal through the session runtime", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      assert.ok(adapter.setThreadGoal);
      assert.ok(adapter.getThreadGoal);
      assert.ok(adapter.clearThreadGoal);

      const goal = yield* adapter.setThreadGoal({
        threadId: asThreadId("thread-1"),
        objective: "Ship goal support",
        tokenBudget: 1_000,
        origin: "user",
      });
      assert.equal(goal.objective, "Ship goal support");
      assert.equal(goal.status, "active");
      assert.equal(goal.tokenBudget, 1_000);
      assert.equal(runtime.setGoalImpl.mock.calls.length, 1);
      assert.equal(runtime.setGoalImpl.mock.calls[0]?.[0].origin, "user");

      const readGoal = yield* adapter.getThreadGoal(asThreadId("thread-1"));
      assert.deepEqual(readGoal, goal);

      const pausedGoal = yield* adapter.setThreadGoal({
        threadId: asThreadId("thread-1"),
        status: "paused",
        origin: "automatic",
      });
      assert.equal(runtime.setGoalImpl.mock.calls[1]?.[0].origin, "automatic");
      assert.equal(pausedGoal.status, "paused");
      assert.equal(pausedGoal.objective, "Ship goal support");
      assert.equal(pausedGoal.tokenBudget, 1_000);

      yield* adapter.clearThreadGoal(asThreadId("thread-1"));
      assert.equal(runtime.clearGoalImpl.mock.calls.length, 1);
      assert.equal(runtime.goalState, null);
    }),
  );

  it.effect("gives a goal that starts work the selected model settings", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime("gpt-5.6-sol");
      assert.ok(adapter.setThreadGoal);
      const threadId = asThreadId("thread-1");
      const modelSelection = createModelSelection(
        ProviderInstanceId.make("codex"),
        "gpt-6.3-astra",
        [
          { id: "reasoningEffort", value: "high" },
          { id: "fastMode", value: true },
        ],
      );
      const base = { threadId, modelSelection, origin: "user" as const };
      const settings = { model: "gpt-6.3-astra", effort: "high", serviceTier: "fast" };

      yield* adapter.setThreadGoal({ ...base, objective: "Ship it" });
      yield* adapter.setThreadGoal({ ...base, status: "paused" });
      yield* adapter.setThreadGoal({ ...base, tokenBudget: 5 });
      yield* adapter.setThreadGoal({ ...base, status: "active" });
      yield* adapter.setThreadGoal({
        ...base,
        objective: "Another account's model",
        modelSelection: { ...modelSelection, instanceId: ProviderInstanceId.make("codex-work") },
      });

      assert.deepEqual(
        runtime.setGoalImpl.mock.calls.map(([goal]) => goal.settings),
        [settings, undefined, undefined, settings, undefined],
      );
    }),
  );

  it.effect("maps safety-buffering updates and preserves a remapped parent turn", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-safety-buffering"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-07-09T00:00:00.000Z",
        method: "model/safetyBuffering/updated",
        threadId: asThreadId("thread-1"),
        providerThreadId: "provider-child-thread-1",
        turnId: asTurnId("parent-turn-1"),
        payload: {
          threadId: "provider-child-thread-1",
          turnId: "provider-child-turn-1",
          model: "gpt-5.6-sol",
          useCases: ["cyber"],
          reasons: ["additional-review"],
          showBufferingUi: true,
          fasterModel: "gpt-5.5",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.deepStrictEqual(firstEvent.value, {
        type: "model.safety-buffering.updated",
        eventId: "evt-safety-buffering",
        provider: "codex",
        threadId: "thread-1",
        createdAt: "2026-07-09T00:00:00.000Z",
        turnId: "parent-turn-1",
        providerRefs: {
          providerThreadId: "provider-child-thread-1",
          providerTurnId: "parent-turn-1",
        },
        raw: {
          source: "codex.app-server.notification",
          method: "model/safetyBuffering/updated",
          payload: {
            threadId: "provider-child-thread-1",
            turnId: "provider-child-turn-1",
            model: "gpt-5.6-sol",
            useCases: ["cyber"],
            reasons: ["additional-review"],
            showBufferingUi: true,
            fasterModel: "gpt-5.5",
          },
        },
        payload: {
          model: "gpt-5.6-sol",
          useCases: ["cyber"],
          reasons: ["additional-review"],
          showBufferingUi: true,
          fasterModel: "gpt-5.5",
        },
      });
    }),
  );

  it.effect("uses item startedAtMs for canonical item.started timestamps", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-msg-started"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/started",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("msg_1"),
        payload: {
          startedAtMs: 1_778_000_001_234,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg_1",
            text: "draft",
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.started");
      if (firstEvent.value.type !== "item.started") {
        return;
      }
      assert.equal(firstEvent.value.createdAt, "2026-05-05T16:53:21.234Z");
      assert.equal(firstEvent.value.itemId, "msg_1");
      assert.equal(firstEvent.value.payload.itemType, "assistant_message");
    }),
  );

  it.effect("maps completed agent message items to canonical item.completed events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-msg-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("msg_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "msg_1",
            text: "done",
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.createdAt, "2026-05-05T16:53:20.000Z");
      assert.equal(firstEvent.value.itemId, "msg_1");
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.itemType, "assistant_message");
    }),
  );

  it.effect("gives a finished MCP call whose tool ships an app its app and full result", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-mcp-app-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("mcp_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "mcpToolCall",
            id: "mcp_1",
            server: "probe-apps",
            tool: "show_counter",
            status: "completed",
            arguments: { start: 3 },
            mcpAppResourceUri: "ui://probe-apps/counter.html",
            result: {
              content: [{ type: "text", text: "Counter at 3" }],
              structuredContent: { count: 3 },
            },
          },
        },
      });
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.deepEqual(firstEvent.value.payload.mcpApp, {
        server: "probe-apps",
        tool: "show_counter",
        resourceUri: "ui://probe-apps/counter.html",
        arguments: { start: 3 },
        result: {
          content: [{ type: "text", text: "Counter at 3" }],
          structuredContent: { count: 3 },
        },
      });
    }),
  );

  it.effect("maps completed Codex review items with their final review text", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-review-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-review"),
        itemId: asItemId("review_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-review",
          item: {
            type: "exitedReviewMode",
            id: "review_1",
            review: "Found one correctness issue in the reconnect path.",
          },
        },
      });
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.payload.itemType, "review_exited");
      assert.equal(firstEvent.value.payload.title, "Review completed");
      assert.equal(
        firstEvent.value.payload.detail,
        "Found one correctness issue in the reconnect path.",
      );
    }),
  );

  it.effect("maps context compaction items to canonical lifecycle events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-context-compaction-started"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/started",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("compact_1"),
        payload: {
          startedAtMs: 1_778_000_001_234,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "contextCompaction",
            id: "compact_1",
            summary: "Summarizing earlier context",
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.started");
      if (firstEvent.value.type !== "item.started") {
        return;
      }
      assert.equal(firstEvent.value.payload.itemType, "context_compaction");
      assert.equal(firstEvent.value.payload.status, "inProgress");
      assert.equal(firstEvent.value.payload.detail, "Summarizing earlier context");
    }),
  );

  it.effect("maps completed plan items to canonical proposed-plan completion events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-plan-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/completed",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("plan_1"),
        payload: {
          completedAtMs: 1_778_000_000_000,
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "plan",
            id: "plan_1",
            text: "## Final plan\n\n- one\n- two",
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "turn.proposed.completed");
      if (firstEvent.value.type !== "turn.proposed.completed") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.planMarkdown, "## Final plan\n\n- one\n- two");
    }),
  );

  it.effect("maps Codex thread/deleted notifications to canonical thread state events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-thread-deleted"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/deleted",
        threadId: asThreadId("thread-1"),
        payload: {
          threadId: "provider-thread-1",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "thread.state.changed");
      if (firstEvent.value.type !== "thread.state.changed") {
        return;
      }
      assert.equal(firstEvent.value.payload.state, "deleted");
      assert.deepEqual(firstEvent.value.payload.detail, {
        threadId: "provider-thread-1",
      });
    }),
  );

  it.effect("maps raw response web search completions to canonical completed tool events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-raw-web-search-complete"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "rawResponseItem/completed",
        threadId: asThreadId("thread-1"),
        payload: {
          threadId: "provider-thread-1",
          turnId: "turn-1",
          item: {
            type: "web_search_call",
            id: "ws_1",
            status: "completed",
            action: {
              type: "search",
              query: "activity feed stale",
            },
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "item.completed");
      if (firstEvent.value.type !== "item.completed") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.itemId, "ws_1");
      assert.equal(firstEvent.value.payload.itemType, "web_search");
      assert.equal(firstEvent.value.payload.status, "completed");
      assert.equal(firstEvent.value.payload.detail, "activity feed stale");
    }),
  );

  it.effect("maps plan deltas to canonical proposed-plan delta events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-plan-delta"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/plan/delta",
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        itemId: asItemId("plan_1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          itemId: "plan_1",
          delta: "## Final plan",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "turn.proposed.delta");
      if (firstEvent.value.type !== "turn.proposed.delta") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.delta, "## Final plan");
    }),
  );

  it.effect("maps session/closed lifecycle events to canonical session.exited runtime events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-session-closed"),
        kind: "session",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "session/closed",
        message: "Session stopped",
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "session.exited");
      if (firstEvent.value.type !== "session.exited") {
        return;
      }
      assert.equal(firstEvent.value.threadId, "thread-1");
      assert.equal(firstEvent.value.payload.reason, "Session stopped");
    }),
  );

  it.effect("maps retryable Codex error notifications to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-retryable-error"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "Reconnecting... 2/5",
          },
          willRetry: true,
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.message, "Reconnecting... 2/5");
      assert.equal(firstEvent.value.payload.warningKind, "api-retry");
    }),
  );

  it.effect("treats a retryable auth error as terminal instead of a warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
        Effect.forkChild,
      );

      yield* runtime.emit({
        id: asEventId("evt-retryable-auth-error"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "unexpected status 401 Unauthorized: Missing bearer or basic authentication",
          },
          willRetry: true,
        },
      } satisfies ProviderEvent);

      const [firstEvent, secondEvent] = yield* Fiber.join(eventsFiber);

      // Retrying cannot heal an expired credential; the sign-in surface must
      // appear on the first attempt, not after the reconnect schedule runs out.
      assert.equal(firstEvent?.type, "runtime.error");
      if (firstEvent?.type !== "runtime.error") {
        return;
      }
      assert.equal(firstEvent.payload.class, "authentication_error");
      assert.equal(secondEvent?.type, "session.exited");
    }),
  );

  it.effect("names the failure from Codex's own error code", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 3)).pipe(
        Effect.forkChild,
      );

      // A dropped stream whose upstream answered 429 is a rate limit, not a
      // network fault, and the message alone says neither.
      yield* runtime.emit({
        id: asEventId("evt-coded-error"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "stream disconnected before completion",
            codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } },
          },
          willRetry: false,
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-coded-turn-failure"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:01.000Z",
        method: "turn/completed",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            items: [],
            status: "failed",
            error: { message: "Codex ran out of room", codexErrorInfo: "contextWindowExceeded" },
          },
        },
      } satisfies ProviderEvent);

      // An interrupted turn can carry an error as well; it did not fail.
      yield* runtime.emit({
        id: asEventId("evt-coded-turn-interrupt"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:02.000Z",
        method: "turn/completed",
        turnId: asTurnId("turn-2"),
        payload: {
          threadId: "thread-1",
          turn: {
            id: "turn-2",
            items: [],
            status: "interrupted",
            error: { message: "Stopped", codexErrorInfo: "usageLimitExceeded" },
          },
        },
      } satisfies ProviderEvent);

      const [runtimeError, turnCompleted, turnInterrupted] = yield* Fiber.join(eventsFiber);
      assert.equal(runtimeError?.type, "runtime.error");
      if (runtimeError?.type === "runtime.error") {
        assert.equal(runtimeError.payload.failureCategory, "rate_limit");
      }
      assert.equal(turnCompleted?.type, "turn.completed");
      if (turnCompleted?.type === "turn.completed") {
        assert.equal(turnCompleted.payload.failureCategory, "context_length");
      }
      assert.equal(turnInterrupted?.type, "turn.completed");
      if (turnInterrupted?.type === "turn.completed") {
        assert.equal(turnInterrupted.payload.state, "interrupted");
        assert.equal(turnInterrupted.payload.failureCategory, undefined);
      }
      // Codes Codex may add later name nothing yet.
      assert.equal(codexFailureCategory("someFutureCode"), undefined);
      assert.equal(codexFailureCategory({ someFutureCode: {} }), undefined);
    }),
  );

  it.effect("maps process stderr notifications to runtime.warning", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-process-stderr"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        turnId: asTurnId("turn-1"),
        message: "The filename or extension is too long. (os error 206)",
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.warning");
      if (firstEvent.value.type !== "runtime.warning") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(
        firstEvent.value.payload.message,
        "The filename or extension is too long. (os error 206)",
      );
    }),
  );

  for (const [selected, resolved] of [
    ["gpt-6.3-astra", "gpt-6.3-astra"],
    ["gpt-5.5-codex", "gpt-5.5"],
  ] as const) {
    it.effect(`hides the Codex resume warning only for the selected model ${selected}`, () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime(selected);
        const firstEvent = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
        const warning = (model: string) =>
          "This session was recorded with model `gpt-6.2-astra` but is resuming with `" +
          model +
          "`. Consider switching back to `gpt-6.2-astra` as it may affect Codex performance.";
        for (const model of [resolved, "gpt-6.1-sol"]) {
          yield* runtime.emit({
            id: asEventId(model),
            kind: "notification",
            provider: ProviderDriverKind.make("codex"),
            threadId: asThreadId("thread-1"),
            createdAt: "2026-01-01T00:00:00.000Z",
            method: "warning",
            payload: { threadId: "thread-1", message: warning(model) },
          });
        }
        const event = yield* Fiber.join(firstEvent);
        assert.ok(Option.isSome(event) && event.value.type === "runtime.warning");
        assert.equal(event.value.payload.message, warning("gpt-6.1-sol"));
      }),
    );
  }
  it.effect("drops HTTPS fallback on success and keeps the same warning on a later failure", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const events = yield* Stream.take(adapter.streamEvents, 10).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      const base = {
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
      } as const;
      const message =
        "Falling back from WebSockets to HTTPS transport. stream disconnected before completion";
      for (const status of ["completed", "failed", "interrupted"] as const) {
        const turnId = asTurnId(`turn-${status}`);
        yield* runtime.emit({
          ...base,
          id: asEventId(`start-${status}`),
          method: "turn/started",
          providerThreadId: "thread-1",
          turnId,
        });
        if (status === "completed") {
          yield* runtime.emit({
            ...base,
            id: asEventId("child-warning"),
            method: "warning",
            payload: { threadId: "child", message },
          });
        }
        yield* runtime.emit({
          ...base,
          id: asEventId(`warning-${status}`),
          method: "warning",
          payload: { threadId: "thread-1", message },
        });
        if (status === "completed") {
          yield* runtime.emit({
            ...base,
            id: asEventId("socket-error"),
            method: "process/stderr",
            message: "failed to connect to websocket",
          });
        }
        yield* runtime.emit({
          ...base,
          id: asEventId(`end-${status}`),
          method: "turn/completed",
          turnId,
          payload: { threadId: "thread-1", turn: { id: turnId, items: [], status } },
        });
      }
      const results = Array.from(yield* Fiber.join(events).pipe(Effect.timeout("1 second")));
      assert.deepStrictEqual(
        results.map((event) => event.type),
        [
          "turn.started",
          "runtime.warning",
          "runtime.error",
          "turn.completed",
          "turn.started",
          "runtime.warning",
          "turn.completed",
          "turn.started",
          "runtime.warning",
          "turn.completed",
        ],
      );
      assert.equal(results[1]?.eventId, "child-warning");
      assert.equal(results[5]?.turnId, "turn-failed");
      assert.equal(results[8]?.turnId, "turn-interrupted");
    }),
  );

  it.effect("shows a config warning once, not again for each thread Codex opens", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.take(adapter.streamEvents, 2).pipe(
        Stream.runCollect,
        Effect.forkChild,
      );
      const stale = "`[features].multi_agent` is deprecated.";
      const warning = (id: string, method: string, payload: unknown, threadId = "thread-1") =>
        runtime.emit({
          id: asEventId(id),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method,
          payload: { ...(payload as object), threadId },
        } as ProviderEvent);

      yield* warning("evt-config", "configWarning", { summary: stale, details: null });
      yield* warning("evt-main", "warning", { message: stale });
      yield* warning("evt-subagent", "warning", { message: stale }, "child-thread");
      yield* warning("evt-other", "warning", { message: "Something else went wrong." });

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.deepStrictEqual(
        events.map((event) =>
          event.type === "config.warning"
            ? event.payload.summary
            : event.type === "runtime.warning"
              ? event.payload.message
              : event.type,
        ),
        [stale, "Something else went wrong."],
      );
    }),
  );

  it.effect("maps realtime started notifications with upstream realtime session ids", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-realtime-started"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/realtime/started",
        payload: {
          threadId: "thread-1",
          realtimeSessionId: "realtime-session-1",
          version: "v2",
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "thread.realtime.started");
      if (firstEvent.value.type !== "thread.realtime.started") {
        return;
      }
      assert.equal(firstEvent.value.threadId, "thread-1");
      assert.equal(firstEvent.value.payload.realtimeSessionId, "realtime-session-1");
    }),
  );

  it.effect("maps realtime transcript completion and SDP notifications", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
        Effect.forkChild,
      );

      yield* runtime.emit({
        id: asEventId("evt-realtime-transcript-done"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/realtime/transcript/done",
        payload: {
          threadId: "provider-thread-1",
          role: "assistant",
          text: "The final spoken answer.",
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-realtime-sdp"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:01.000Z",
        method: "thread/realtime/sdp",
        payload: {
          threadId: "provider-thread-1",
          sdp: "v=0\r\n",
        },
      } satisfies ProviderEvent);

      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "thread.realtime.transcript.done");
      if (events[0]?.type === "thread.realtime.transcript.done") {
        assert.deepEqual(events[0].payload, {
          role: "assistant",
          text: "The final spoken answer.",
        });
      }
      assert.equal(events[1]?.type, "thread.realtime.sdp");
      if (events[1]?.type === "thread.realtime.sdp") {
        assert.deepEqual(events[1].payload, { sdp: "v=0\r\n" });
      }
    }),
  );

  it.effect("maps fatal websocket stderr notifications to runtime.error", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-process-stderr-websocket"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        turnId: asTurnId("turn-1"),
        message:
          "2026-03-31T18:14:06.833399Z ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 503 Service Unavailable, url: wss://chatgpt.com/backend-api/codex/responses",
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "runtime.error");
      if (firstEvent.value.type !== "runtime.error") {
        return;
      }
      assert.equal(firstEvent.value.turnId, "turn-1");
      assert.equal(firstEvent.value.payload.class, "provider_error");
      assert.equal(
        firstEvent.value.payload.message,
        "2026-03-31T18:14:06.833399Z ERROR codex_api::endpoint::responses_websocket: failed to connect to websocket: HTTP error: 503 Service Unavailable, url: wss://chatgpt.com/backend-api/codex/responses",
      );
    }),
  );

  it.effect("adds login guidance to Codex authentication runtime errors", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const authRecoveryEventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "runtime.error" || event.type === "session.exited",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-codex-auth-error"),
        kind: "error",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        message: "Not logged in",
      } satisfies ProviderEvent);

      const authRecoveryEvents = Array.from(yield* Fiber.join(authRecoveryEventsFiber));
      const runtimeError = authRecoveryEvents.find((event) => event.type === "runtime.error");
      const sessionExited = authRecoveryEvents.find((event) => event.type === "session.exited");

      assert.equal(runtimeError?.type, "runtime.error");
      if (runtimeError?.type !== "runtime.error") {
        return;
      }
      assert.equal(
        runtimeError.payload.message,
        "Not logged in Run `codex login` in a terminal, then retry.",
      );
      assert.equal(runtimeError.payload.class, "authentication_error");
      assert.equal(sessionExited?.type, "session.exited");
      if (sessionExited?.type !== "session.exited") {
        return;
      }
      assert.deepEqual(sessionExited.payload, {
        reason: "Authentication failed",
        recoverable: true,
        exitKind: "error",
      });
      assert.equal(runtime.closeImpl.mock.calls.length, 1);
    }),
  );

  const staleSignInError = (id: string): ProviderEvent => ({
    id: asEventId(id),
    kind: "notification",
    provider: ProviderDriverKind.make("codex"),
    threadId: asThreadId("thread-1"),
    createdAt: "2026-01-01T00:00:00.000Z",
    method: "error",
    turnId: asTurnId("turn-1"),
    payload: {
      threadId: "thread-1",
      turnId: "turn-1",
      error: {
        message:
          "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again.",
        codexErrorInfo: "unauthorized",
      },
      willRetry: false,
    },
  });
  // The agent answering clears the mark of an earlier resend on this thread.
  const agentAnswers = (runtime: FakeCodexRuntime, id: string, turnId = "turn-1") =>
    runtime.emit({
      id: asEventId(id),
      kind: "notification",
      provider: ProviderDriverKind.make("codex"),
      threadId: asThreadId("thread-1"),
      createdAt: "2026-01-01T00:00:00.000Z",
      method: "item/agentMessage/delta",
      turnId: asTurnId(turnId),
      itemId: asItemId(id),
      payload: { itemId: id, threadId: "thread-1", turnId, delta: "Hi." },
    });
  // The tests share one adapter, so an earlier test's resend must not decide this one's.
  const clearResendMark = (id: string) =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const cleared = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "content.delta",
      ).pipe(Stream.runHead, Effect.forkChild);
      yield* agentAnswers(runtime, id);
      yield* Fiber.join(cleared);
    });
  const signInOutcome = (adapter: CodexAdapterShape) =>
    Stream.filter(
      adapter.streamEvents,
      (event) =>
        event.type === "runtime.error" ||
        event.type === "session.exited" ||
        (event.type === "runtime.warning" && event.payload.warningKind === "sign-in-resend"),
    ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

  it.effect("sends a person's untouched message again once when Codex's sign-in goes stale", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const send = adapter.sendTurn({
        threadId: asThreadId("thread-1"),
        input: "hello",
        attachments: [],
        resend: { messageId: asMessageId("message-1"), chainEpoch: 4 },
      });
      yield* send;
      const firstFiber = yield* signInOutcome(adapter);
      yield* runtime.emit(staleSignInError("evt-stale-sign-in-1"));

      const first = Array.from(yield* Fiber.join(firstFiber));
      assert.deepEqual(
        first.map((event) => event.type),
        ["runtime.warning", "session.exited"],
      );
      const exited = first[1];
      assert.deepEqual(exited?.type === "session.exited" ? exited.payload.resendTurn : undefined, {
        messageId: asMessageId("message-1"),
        chainEpoch: 4,
        error:
          "Your access token could not be refreshed because your refresh token was already used. Please log out and sign in again. Run `codex login` in a terminal, then retry.",
      });
      // Already gone when the exit is read, so the resend gets a fresh app server.
      assert.equal(yield* adapter.hasSession(asThreadId("thread-1")), false);
      assert.equal(runtime.closeImpl.mock.calls.length, 1);

      // A fresh app server that fails too means the sign-in itself is bad.
      const { runtime: second } = yield* startLifecycleRuntime();
      yield* send;
      const secondFiber = yield* signInOutcome(adapter);
      yield* second.emit(staleSignInError("evt-stale-sign-in-2"));
      const repeat = Array.from(yield* Fiber.join(secondFiber));
      assert.deepEqual(
        repeat.map((event) => event.type),
        ["runtime.error", "session.exited"],
      );
      const repeatExit = repeat[1];
      assert.equal(
        repeatExit?.type === "session.exited" ? repeatExit.payload.resendTurn : "missing",
        undefined,
      );

      // Once the agent answers, a later stale sign-in gets its one resend again.
      const { runtime: third } = yield* startLifecycleRuntime();
      yield* send;
      yield* agentAnswers(third, "evt-answered");
      third.sendTurnImpl.mockImplementationOnce(() =>
        Promise.resolve({ threadId: asThreadId("thread-1"), turnId: asTurnId("turn-2") }),
      );
      yield* send;
      const thirdFiber = yield* signInOutcome(adapter);
      yield* third.emit({
        ...staleSignInError("evt-stale-sign-in-3"),
        turnId: asTurnId("turn-2"),
      });
      assert.equal(Array.from(yield* Fiber.join(thirdFiber))[0]?.type, "runtime.warning");
    }),
  );

  it.effect("reports a sign-in failure when sending the message again wouldn't be right", () =>
    Effect.gen(function* () {
      yield* clearResendMark("evt-clear-before-reported");
      const reported = (
        arrange: (
          adapter: CodexAdapterShape,
          runtime: FakeCodexRuntime,
        ) => Effect.Effect<unknown, ProviderAdapterError>,
        id: string,
      ) =>
        Effect.gen(function* () {
          const { adapter, runtime } = yield* startLifecycleRuntime();
          yield* arrange(adapter, runtime);
          const fiber = yield* signInOutcome(adapter);
          yield* runtime.emit(staleSignInError(id));
          return Array.from(yield* Fiber.join(fiber))[0]?.type;
        });
      const threadId = asThreadId("thread-1");
      const sent = { threadId, input: "hello", attachments: [] };
      const allowed = { ...sent, resend: { messageId: asMessageId("message-1") } };

      // The server gave no leave: an agent wrote it, or it carried more than its words.
      assert.equal(yield* reported((adapter) => adapter.sendTurn(sent), "evt-1"), "runtime.error");
      // Codex had started on it: resending could repeat what it did.
      assert.equal(
        yield* reported(
          (adapter, runtime) =>
            adapter.sendTurn(allowed).pipe(Effect.andThen(agentAnswers(runtime, "evt-worked"))),
          "evt-2",
        ),
        "runtime.error",
      );
      // A background agent of an older turn talking after doesn't undo that.
      assert.equal(
        yield* reported(
          (adapter, runtime) =>
            adapter
              .sendTurn(allowed)
              .pipe(
                Effect.andThen(agentAnswers(runtime, "evt-worked-too")),
                Effect.andThen(agentAnswers(runtime, "evt-older-turn", "turn-0")),
              ),
          "evt-2b",
        ),
        "runtime.error",
      );
      // A failure of another turn says nothing about their message.
      assert.equal(
        yield* reported(
          (adapter, runtime) =>
            Effect.gen(function* () {
              runtime.sendTurnImpl.mockImplementationOnce(() =>
                Promise.resolve({ threadId, turnId: asTurnId("turn-other") }),
              );
              yield* adapter.sendTurn(allowed);
            }),
          "evt-2c",
        ),
        "runtime.error",
      );
      // Someone steered into it: the resend wouldn't carry that.
      assert.equal(
        yield* reported(
          (adapter) =>
            adapter.sendTurn(allowed).pipe(
              Effect.andThen(
                adapter.steerTurn!({
                  threadId,
                  expectedTurnId: asTurnId("turn-1"),
                  input: "also this",
                  attachments: [],
                }),
              ),
            ),
          "evt-3",
        ),
        "runtime.error",
      );
      // A failure in a turn Codex started by itself has no message to send.
      assert.equal(yield* reported(() => Effect.void, "evt-5"), "runtime.error");
    }),
  );

  it.effect("stops the session on a sign-in failure Codex codes but words its own way", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.filter(
        adapter.streamEvents,
        (event) => event.type === "runtime.error" || event.type === "session.exited",
      ).pipe(Stream.take(2), Stream.runCollect, Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-codex-coded-auth-error"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "error",
        turnId: asTurnId("turn-1"),
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          error: {
            message: "Your session has ended. Sign in to continue.",
            codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 401 } },
          },
          willRetry: false,
        },
      } satisfies ProviderEvent);

      const events = Array.from(yield* Fiber.join(eventsFiber));
      const runtimeError = events.find((event) => event.type === "runtime.error");
      assert.equal(runtimeError?.type, "runtime.error");
      if (runtimeError?.type !== "runtime.error") {
        return;
      }
      assert.equal(runtimeError.payload.class, "authentication_error");
      assert.equal(runtimeError.payload.failureCategory, "auth");
      // The next turn starts a fresh app server, which reads the sign-in on disk.
      assert.equal(
        events.some((event) => event.type === "session.exited"),
        true,
      );
      assert.equal(runtime.closeImpl.mock.calls.length, 1);
    }),
  );

  it.effect("preserves Codex permission approval environment identity", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-permission-request"),
        kind: "request",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-06-04T00:00:00.000Z",
        method: "item/permissions/requestApproval",
        requestKind: "permissions",
        requestId: ApprovalRequestId.make("req-permissions-1"),
        payload: {
          cwd: "/tmp/project",
          environmentId: "environment-remote",
          itemId: "item-permissions-1",
          permissions: {
            network: {
              enabled: true,
            },
          },
          startedAtMs: 1_800_000_000_000,
          threadId: "provider-thread-1",
          turnId: "turn-1",
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "request.opened");
      if (firstEvent.value.type !== "request.opened") {
        return;
      }
      assert.equal(firstEvent.value.payload.requestType, "permissions_approval");
      assert.equal(firstEvent.value.payload.environmentId, "environment-remote");
      assert.equal(firstEvent.value.payload.detail, "Requesting network access");
    }),
  );

  it.effect("shows Codex terminal-input approvals with the typed text and Codex's answers", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-terminal-input-request"),
        kind: "request",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-09-29T00:00:00.000Z",
        method: "item/commandExecution/requestApproval",
        requestKind: "terminal-input",
        requestId: ApprovalRequestId.make("req-terminal-input-1"),
        payload: {
          kind: "writeStdin",
          // shlex-joined `write_stdin --session-id 42 "it's ok\n"`
          command: `write_stdin --session-id 42 "it's ok\n"`,
          availableDecisions: ["accept", "cancel"],
          itemId: "item-command-1",
          startedAtMs: 1_800_000_000_000,
          threadId: "provider-thread-1",
          turnId: "turn-1",
        },
      });
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag === "Some" && firstEvent.value.type, "request.opened");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "request.opened") {
        return;
      }
      assert.equal(firstEvent.value.payload.requestType, "terminal_input_approval");
      assert.equal(firstEvent.value.payload.detail, JSON.stringify("it's ok\n"));
      assert.deepStrictEqual(firstEvent.value.payload.availableDecisions, ["accept", "cancel"]);
    }),
  );

  it.effect("keeps Codex's reason beside the command it asks to run", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-command-reason-request"),
        kind: "request",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-10-22T00:00:00.000Z",
        method: "item/commandExecution/requestApproval",
        requestKind: "command",
        requestId: ApprovalRequestId.make("req-command-reason-1"),
        payload: {
          command: "npm install",
          reason: "Needs network access to download packages",
          itemId: "item-command-reason",
          startedAtMs: 1_800_000_000_000,
          threadId: "provider-thread-1",
          turnId: "turn-1",
        },
      });
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag === "Some" && firstEvent.value.type, "request.opened");
      if (firstEvent._tag !== "Some" || firstEvent.value.type !== "request.opened") {
        return;
      }
      assert.equal(firstEvent.value.payload.detail, "npm install");
      assert.equal(firstEvent.value.payload.reason, "Needs network access to download packages");
    }),
  );

  it("reads the typed text out of every quoting style Codex's shlex join produces", () => {
    const cases: ReadonlyArray<readonly [string, string | undefined]> = [
      ["write_stdin --session-id 42 y", '"y"'],
      ["write_stdin --session-id 42 '\n'", '"\\n"'],
      ["write_stdin --session-id 42 'it'\"'\"'s here'", `"it's here"`],
      ['write_stdin --session-id 42 "say \\"hi\\" \\$HOME"', '"say \\"hi\\" $HOME"'],
      ["write_stdin --session-id 42 ''", '""'],
      ["npm test", undefined],
      ["write_stdin --session-id 42 'unterminated", undefined],
    ];
    for (const [command, expected] of cases) {
      assert.equal(describeCodexTerminalInput(command), expected, command);
    }
  });

  it.effect("preserves request type when mapping serverRequest/resolved", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-request-resolved"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "serverRequest/resolved",
        requestKind: "command",
        requestId: ApprovalRequestId.make("req-1"),
        payload: {
          threadId: "thread-1",
          requestId: "req-1",
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "request.resolved");
      if (firstEvent.value.type !== "request.resolved") {
        return;
      }
      assert.equal(firstEvent.value.payload.requestType, "command_execution_approval");
    }),
  );

  it.effect("preserves file-read request type when mapping serverRequest/resolved", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-file-read-request-resolved"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "serverRequest/resolved",
        requestKind: "file-read",
        requestId: ApprovalRequestId.make("req-file-read-1"),
        payload: {
          threadId: "thread-1",
          requestId: "req-file-read-1",
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "request.resolved");
      if (firstEvent.value.type !== "request.resolved") {
        return;
      }
      assert.equal(firstEvent.value.payload.requestType, "file_read_approval");
    }),
  );

  it.effect("preserves explicit empty multi-select user-input answers", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      const event: ProviderEvent = {
        id: asEventId("evt-user-input-empty"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/tool/requestUserInput/answered",
        payload: {
          answers: {
            scope: {
              answers: [],
            },
          },
        },
      };

      yield* runtime.emit(event);
      const firstEvent = yield* Fiber.join(firstEventFiber);

      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "user-input.resolved");
      if (firstEvent.value.type !== "user-input.resolved") {
        return;
      }
      assert.deepEqual(firstEvent.value.payload.answers, {
        scope: [],
      });
    }),
  );

  it.effect("maps windowsSandbox/setupCompleted to session state and warning on failure", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
        Effect.forkChild,
      );

      const event: ProviderEvent = {
        id: asEventId("evt-windows-sandbox-failed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "windowsSandbox/setupCompleted",
        message: "Sandbox setup failed",
        payload: {
          mode: "unelevated",
          success: false,
          error: "unsupported environment",
        },
      };

      yield* runtime.emit(event);
      const events = Array.from(yield* Fiber.join(eventsFiber));

      assert.equal(events.length, 2);

      const firstEvent = events[0];
      const secondEvent = events[1];

      assert.equal(firstEvent?.type, "session.state.changed");
      if (firstEvent?.type === "session.state.changed") {
        assert.equal(firstEvent.payload.state, "error");
        assert.equal(firstEvent.payload.reason, "Sandbox setup failed");
      }

      assert.equal(secondEvent?.type, "runtime.warning");
      if (secondEvent?.type === "runtime.warning") {
        assert.equal(secondEvent.payload.message, "Sandbox setup failed");
      }
    }),
  );

  it.effect(
    "maps requestUserInput requests and answered notifications to canonical user-input events",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
          Effect.forkChild,
        );

        yield* runtime.emit({
          id: asEventId("evt-user-input-requested"),
          kind: "request",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "item/tool/requestUserInput",
          requestId: ApprovalRequestId.make("req-user-input-1"),
          payload: {
            itemId: "item-user-input-1",
            threadId: "thread-1",
            turnId: "turn-1",
            isBlocking: true,
            questions: [
              {
                id: "sandbox_mode",
                header: "Sandbox",
                question: "Which mode should be used?",
                options: [
                  {
                    label: "workspace-write",
                    description: "Allow workspace writes only",
                  },
                ],
              },
            ],
          },
        } satisfies ProviderEvent);
        yield* runtime.emit({
          id: asEventId("evt-user-input-resolved"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "item/tool/requestUserInput/answered",
          requestId: ApprovalRequestId.make("req-user-input-1"),
          payload: {
            answers: {
              sandbox_mode: {
                answers: ["workspace-write"],
              },
            },
          },
        } satisfies ProviderEvent);

        const events = Array.from(yield* Fiber.join(eventsFiber));
        assert.equal(events[0]?.type, "user-input.requested");
        if (events[0]?.type === "user-input.requested") {
          assert.equal(events[0].requestId, "req-user-input-1");
          assert.equal(events[0].payload.questions[0]?.id, "sandbox_mode");
          assert.equal(events[0].payload.questions[0]?.multiSelect, false);
          assert.equal(events[0].payload.isBlocking, true);
        }

        assert.equal(events[1]?.type, "user-input.resolved");
        if (events[1]?.type === "user-input.resolved") {
          assert.equal(events[1].requestId, "req-user-input-1");
          assert.deepEqual(events[1].payload.answers, {
            sandbox_mode: "workspace-write",
          });
        }
      }),
  );

  it.effect("keeps native async choices single-select regardless of the prompt wording", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventsFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 2)).pipe(
        Effect.forkChild,
      );
      const item = {
        id: "async-question-1",
        type: "agentMessage",
        delivery: "async",
        phase: "final_answer",
        text: "Which providers are signed in?\n- Both\n- Only one",
        questions: [
          { title: "Which providers are signed in?", options: ["Both", "Only one"] },
          { title: "Anything else I should know?" },
          {
            title: "Exports are ready.\nSelect all that apply. Which formats do you want?",
            options: ["PDF (Recommended)", "CSV (Recommended)", "  ", "HTML"],
          },
        ],
      };
      const base = {
        kind: "notification" as const,
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      yield* runtime.emit({
        ...base,
        id: asEventId("async-started"),
        method: "item/started",
        payload: { item, threadId: "thread-1", turnId: "turn-1", startedAtMs: 0 },
      });
      yield* runtime.emit({
        ...base,
        id: asEventId("async-completed"),
        method: "item/completed",
        payload: { item, threadId: "thread-1", turnId: "turn-1", completedAtMs: 0 },
      });
      yield* runtime.emit({
        ...base,
        id: asEventId("async-following-text"),
        method: "item/agentMessage/delta",
        payload: {
          itemId: "work-continues",
          threadId: "thread-1",
          turnId: "turn-1",
          delta: "I can keep checking the layout.",
        },
      });
      const events = Array.from(yield* Fiber.join(eventsFiber));
      assert.equal(events[0]?.type, "user-input.requested");
      if (events[0]?.type === "user-input.requested") {
        assert.equal(events[0].requestId, "codex-question:thread-1:async-question-1");
        assert.equal(events[0].payload.isBlocking, false);
        assert.equal(events[0].payload.responseMode, "message");
        assert.deepEqual(
          events[0].payload.questions.map((question) =>
            question.options.map((option) => option.label),
          ),
          [["Both", "Only one"], [], ["PDF (Recommended)", "CSV (Recommended)", "HTML"]],
        );
        assert.deepEqual(
          events[0].payload.questions.map((question) => question.multiSelect),
          [false, false, false],
        );
      }
      assert.equal(events[1]?.type, "content.delta");
    }),
  );

  it.effect("projects provider-cleared input as closed without an answer", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const eventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* runtime.emit({
        id: asEventId("question-closed"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        requestId: ApprovalRequestId.make("input-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "item/tool/requestUserInput/resolved",
        payload: { reason: "turn-completed" },
      });
      const event = yield* Fiber.join(eventFiber);
      assert.equal(event._tag, "Some");
      if (event._tag === "Some") {
        assert.equal(event.value.type, "user-input.resolved");
        assert.deepEqual(event.value.payload, { answers: {}, reason: "turn-completed" });
      }
    }),
  );

  it.effect("unwraps Codex token usage payloads for context window events", () =>
    Effect.gen(function* () {
      const { adapter, runtime } = yield* startLifecycleRuntime();
      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);

      yield* runtime.emit({
        id: asEventId("evt-codex-thread-token-usage-updated"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-1"),
        turnId: asTurnId("turn-1"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/tokenUsage/updated",
        payload: {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: {
            total: {
              inputTokens: 11_833,
              cachedInputTokens: 3456,
              outputTokens: 6,
              reasoningOutputTokens: 0,
              totalTokens: 11_839,
            },
            last: {
              inputTokens: 120,
              cachedInputTokens: 0,
              outputTokens: 6,
              reasoningOutputTokens: 0,
              totalTokens: 126,
            },
            modelContextWindow: 258_400,
          },
        },
      } satisfies ProviderEvent);

      const firstEvent = yield* Fiber.join(firstEventFiber);
      assert.equal(firstEvent._tag, "Some");
      if (firstEvent._tag !== "Some") {
        return;
      }
      assert.equal(firstEvent.value.type, "thread.token-usage.updated");
      if (firstEvent.value.type !== "thread.token-usage.updated") {
        return;
      }

      // Cumulative fields track the session-wide `total`; the `last*` fields and
      // usedTokens (the current context size) track the latest turn.
      assert.deepEqual(firstEvent.value.payload.usage, {
        usedTokens: 126,
        totalProcessedTokens: 11_839,
        maxTokens: 258_400,
        inputTokens: 11_833,
        cachedInputTokens: 3456,
        outputTokens: 6,
        reasoningOutputTokens: 0,
        lastUsedTokens: 126,
        lastInputTokens: 120,
        lastCachedInputTokens: 0,
        lastOutputTokens: 6,
        lastReasoningOutputTokens: 0,
        compactsAutomatically: true,
      });
    }),
  );

  it.effect(
    "attaches per-thread Codex usage estimates after turn completion and invalidates them on rollback",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const secondReadStarted = yield* Deferred.make<void>();
        let resolveRollbackRead:
          | ((value: {
              readonly providerThreadId: string;
              readonly response: EffectCodexSchema.V2GetAccountTokenUsageResponse;
            }) => void)
          | undefined;
        let callCount = 0;
        runtime.readThreadUsageImpl = () => {
          callCount += 1;
          if (callCount === 1) {
            return Promise.resolve({
              providerThreadId: "codex-thread-1",
              response: {
                dailyUsageBuckets: [],
                summary: {},
                threadUsage: {
                  threadId: "codex-thread-1",
                  estimatedUsageCreditsMicros: 2_500_000,
                  estimatedUsageUsdMicros: 45_000,
                  groups: [
                    {
                      model: "gpt-6.2-sol",
                      reasoningEffort: "high",
                      estimatedUsageCreditsMicros: 2_500_000,
                      totalTokens: 11_839,
                    },
                  ],
                },
              },
            });
          }
          Effect.runSync(Deferred.succeed(secondReadStarted, undefined));
          return new Promise((resolve) => {
            resolveRollbackRead = resolve;
          });
        };

        const firstThreeFiber = yield* Stream.runCollect(Stream.take(adapter.streamEvents, 3)).pipe(
          Effect.forkChild,
        );

        yield* runtime.emit({
          id: asEventId("evt-usage-1"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          providerThreadId: "codex-thread-1",
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "codex-thread-1",
            turnId: "turn-1",
            tokenUsage: {
              total: {
                inputTokens: 11_833,
                cachedInputTokens: 3456,
                outputTokens: 6,
                reasoningOutputTokens: 0,
                totalTokens: 11_839,
              },
              last: {
                inputTokens: 120,
                cachedInputTokens: 0,
                outputTokens: 6,
                reasoningOutputTokens: 0,
                totalTokens: 126,
              },
              modelContextWindow: 258_400,
            },
          },
        } satisfies ProviderEvent);

        yield* runtime.emit({
          id: asEventId("evt-turn-1-done"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          providerThreadId: "codex-thread-1",
          turnId: asTurnId("turn-1"),
          createdAt: "2026-01-01T00:00:01.000Z",
          method: "turn/completed",
          payload: {
            threadId: "codex-thread-1",
            turn: { id: "turn-1", items: [], status: "completed", error: null },
          },
        } satisfies ProviderEvent);

        const firstBatch = Array.from(yield* Fiber.join(firstThreeFiber));
        assert.equal(firstBatch.length, 3);
        const enriched = firstBatch[2];
        assert.equal(enriched?.type, "thread.token-usage.updated");
        if (enriched?.type === "thread.token-usage.updated") {
          assert.equal(enriched.eventId, asEventId("evt-turn-1-done:thread-usage"));
          assert.equal(enriched.turnId, asTurnId("turn-1"));
          assert.deepEqual(enriched.payload.usage.threadUsage, {
            estimatedUsageCreditsMicros: 2_500_000,
            estimatedUsageUsdMicros: 45_000,
            groups: [
              {
                model: "gpt-6.2-sol",
                reasoningEffort: "high",
                estimatedUsageCreditsMicros: 2_500_000,
                totalTokens: 11_839,
              },
            ],
          });
        }

        // Emit a mid-turn update for turn 2; it carries forward turn 1's threadUsage
        // until turn 2 completes, then rollback drops it completely.
        const carriedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
        yield* runtime.emit({
          id: asEventId("evt-usage-2"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          providerThreadId: "codex-thread-1",
          turnId: asTurnId("turn-2"),
          createdAt: "2026-01-01T00:00:02.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "codex-thread-1",
            turnId: "turn-2",
            tokenUsage: {
              total: {
                inputTokens: 20_000,
                cachedInputTokens: 5000,
                outputTokens: 100,
                reasoningOutputTokens: 0,
                totalTokens: 20_100,
              },
              last: {
                inputTokens: 200,
                cachedInputTokens: 0,
                outputTokens: 50,
                reasoningOutputTokens: 0,
                totalTokens: 250,
              },
              modelContextWindow: 258_400,
            },
          },
        } satisfies ProviderEvent);

        const carried = yield* Fiber.join(carriedFiber);
        assert.equal(carried._tag, "Some");
        if (carried._tag === "Some" && carried.value.type === "thread.token-usage.updated") {
          assert.equal(
            carried.value.payload.usage.threadUsage?.estimatedUsageCreditsMicros,
            2_500_000,
          );
        }

        // Complete turn 2 (starting an in-flight readThreadUsage), then immediately roll back.
        const turn2DoneFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
        yield* runtime.emit({
          id: asEventId("evt-turn-2-done"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          providerThreadId: "codex-thread-1",
          turnId: asTurnId("turn-2"),
          createdAt: "2026-01-01T00:00:03.000Z",
          method: "turn/completed",
          payload: {
            threadId: "codex-thread-1",
            turn: { id: "turn-2", items: [], status: "completed", error: null },
          },
        } satisfies ProviderEvent);
        const turn2Done = yield* Fiber.join(turn2DoneFiber);
        assert.equal(turn2Done._tag, "Some");
        yield* Deferred.await(secondReadStarted);

        yield* adapter.rollbackThread(asThreadId("thread-1"), 1);

        // Even if the superseded in-flight read resolves late, it must be discarded.
        resolveRollbackRead?.({
          providerThreadId: "codex-thread-1",
          response: {
            dailyUsageBuckets: [],
            summary: {},
            threadUsage: {
              threadId: "codex-thread-1",
              estimatedUsageCreditsMicros: 9_999_999,
              groups: [],
            },
          },
        });
        yield* Effect.yieldNow;

        // Next token notification after rollback must NOT inherit pre-rollback spend.
        const afterRollbackFiber = yield* Stream.runHead(adapter.streamEvents).pipe(
          Effect.forkChild,
        );
        yield* runtime.emit({
          id: asEventId("evt-usage-after-rollback"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          providerThreadId: "codex-thread-1",
          turnId: asTurnId("turn-3"),
          createdAt: "2026-01-01T00:00:04.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "codex-thread-1",
            turnId: "turn-3",
            tokenUsage: {
              total: {
                inputTokens: 1_000,
                cachedInputTokens: 0,
                outputTokens: 10,
                reasoningOutputTokens: 0,
                totalTokens: 1_010,
              },
              last: {
                inputTokens: 1_000,
                cachedInputTokens: 0,
                outputTokens: 10,
                reasoningOutputTokens: 0,
                totalTokens: 1_010,
              },
              modelContextWindow: 258_400,
            },
          },
        } satisfies ProviderEvent);

        const afterRollback = yield* Fiber.join(afterRollbackFiber);
        assert.equal(afterRollback._tag, "Some");
        if (afterRollback._tag === "Some") {
          assert.equal(afterRollback.value.type, "thread.token-usage.updated");
          if (afterRollback.value.type === "thread.token-usage.updated") {
            assert.equal(afterRollback.value.payload.usage.threadUsage, undefined);
          }
        }
      }),
  );

  it.effect(
    "reads Codex threadUsage even when turn/completed precedes the first tokenUsage notification",
    () =>
      Effect.gen(function* () {
        const { adapter, runtime } = yield* startLifecycleRuntime();
        const readDone = yield* Deferred.make<void>();
        runtime.readThreadUsageImpl = () =>
          Promise.resolve({
            providerThreadId: "codex-thread-resumed",
            response: {
              dailyUsageBuckets: [],
              summary: {},
              threadUsage: {
                threadId: "codex-thread-resumed",
                estimatedUsageCreditsMicros: 1_250_000,
                groups: [],
              },
            },
          }).finally(() => {
            Effect.runSync(Deferred.succeed(readDone, undefined));
          });

        const completedFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
        yield* runtime.emit({
          id: asEventId("evt-resumed-done"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          providerThreadId: "codex-thread-resumed",
          turnId: asTurnId("turn-resumed"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "turn/completed",
          payload: {
            threadId: "codex-thread-resumed",
            turn: { id: "turn-resumed", items: [], status: "completed", error: null },
          },
        } satisfies ProviderEvent);
        yield* Fiber.join(completedFiber);
        yield* Deferred.await(readDone);
        yield* Effect.yieldNow;

        const tokenFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
        yield* runtime.emit({
          id: asEventId("evt-resumed-tokens"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-1"),
          providerThreadId: "codex-thread-resumed",
          turnId: asTurnId("turn-resumed"),
          createdAt: "2026-01-01T00:00:01.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "codex-thread-resumed",
            turnId: "turn-resumed",
            tokenUsage: {
              total: {
                inputTokens: 4_000,
                cachedInputTokens: 1_000,
                outputTokens: 50,
                reasoningOutputTokens: 0,
                totalTokens: 4_050,
              },
              last: {
                inputTokens: 4_000,
                cachedInputTokens: 1_000,
                outputTokens: 50,
                reasoningOutputTokens: 0,
                totalTokens: 4_050,
              },
              modelContextWindow: 258_400,
            },
          },
        } satisfies ProviderEvent);

        const tokenEvent = yield* Fiber.join(tokenFiber);
        assert.equal(tokenEvent._tag, "Some");
        if (tokenEvent._tag === "Some" && tokenEvent.value.type === "thread.token-usage.updated") {
          assert.equal(
            tokenEvent.value.payload.usage.threadUsage?.estimatedUsageCreditsMicros,
            1_250_000,
          );
        }
      }),
  );
});

const scopedLifecycleRuntimeFactory = makeScopedRuntimeFactory();
const scopedLifecycleLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: scopedLifecycleRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

scopedLifecycleLayer("CodexAdapterLive scoped lifecycle", (it) => {
  it.effect("closes the externally owned session scope on stopSession", () =>
    Effect.gen(function* () {
      scopedLifecycleRuntimeFactory.releasedThreadIds.length = 0;
      const adapter = yield* CodexAdapter;

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-stop"),
        runtimeMode: "full-access",
      });

      const runtime = scopedLifecycleRuntimeFactory.lastRuntime;
      assert.ok(runtime);

      yield* adapter.stopSession(asThreadId("thread-stop"));

      assert.equal(runtime.closeImpl.mock.calls.length, 1);
      assert.deepStrictEqual(scopedLifecycleRuntimeFactory.releasedThreadIds, [
        asThreadId("thread-stop"),
      ]);
      assert.equal(yield* adapter.hasSession(asThreadId("thread-stop")), false);
    }),
  );
});

it.live.skipIf(process.platform === "win32")(
  "proves the app server and the shells it started are gone after a stop",
  () =>
    Effect.gen(function* () {
      const agent = yield* startTestAgentProcess;
      const factory = makeScopedRuntimeFactory({ agent });
      const adapter = yield* makeCodexAdapter(decodeCodexSettings({}), {
        makeRuntime: factory.factory,
      });
      const threadId = asThreadId("thread-confirm");
      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId,
        runtimeMode: "full-access",
      });
      // A stop for a move notes what it started first (ProviderService does).
      yield* adapter.noteBeforeStop!(threadId);
      yield* adapter.stopSession(threadId);
      // The stop ended the app server; a shell it put in a group of its own lives on.
      assert.equal(isProcessRunning(agent.shellPid), true);

      assert.deepStrictEqual(yield* adapter.confirmThreadStopped!(threadId), { confirmed: true });
      assert.equal(isProcessRunning(agent.shellPid), false);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), process.cwd()),
          ServerSettingsService.layerTest(),
          providerSessionDirectoryTestLayer,
        ).pipe(Layer.provideMerge(NodeServices.layer)),
      ),
    ),
);

const scopedFailureRuntimeFactory = makeScopedRuntimeFactory({ failConstruction: true });
const scopedFailureLayer = it.layer(
  Layer.effect(
    CodexAdapter,
    Effect.gen(function* () {
      const codexConfig = decodeCodexSettings({});
      return yield* makeCodexAdapter(codexConfig, {
        makeRuntime: scopedFailureRuntimeFactory.factory,
      });
    }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
    Layer.provideMerge(ServerSettingsService.layerTest()),
    Layer.provideMerge(providerSessionDirectoryTestLayer),
    Layer.provideMerge(NodeServices.layer),
  ),
);

scopedFailureLayer("CodexAdapterLive scoped startup failure", (it) => {
  it.effect("closes the externally owned session scope when startSession fails", () =>
    Effect.gen(function* () {
      scopedFailureRuntimeFactory.releasedThreadIds.length = 0;
      const adapter = yield* CodexAdapter;

      const result = yield* adapter
        .startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: asThreadId("thread-fail"),
          runtimeMode: "full-access",
        })
        .pipe(Effect.result);

      assert.equal(result._tag, "Failure");
      assert.equal(result.failure._tag, "ProviderAdapterProcessError");
      assert.deepStrictEqual(scopedFailureRuntimeFactory.releasedThreadIds, [
        asThreadId("thread-fail"),
      ]);
      assert.equal(yield* adapter.hasSession(asThreadId("thread-fail")), false);
    }),
  );
});

it.effect("flushes managed native logs when the adapter layer shuts down", () =>
  Effect.gen(function* () {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "t3-codex-adapter-native-log-"));
    const basePath = path.join(tempDir, "provider-native.ndjson");
    const runtimeFactory = makeRuntimeFactory();
    const scope = yield* Scope.make("sequential");
    let scopeClosed = false;

    try {
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, {
            makeRuntime: runtimeFactory.factory,
            nativeEventLogPath: basePath,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );
      const context = yield* Layer.buildWithScope(layer, scope);
      const adapter = yield* Effect.service(CodexAdapter).pipe(Effect.provide(context));

      yield* adapter.startSession({
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        runtimeMode: "full-access",
      });

      const runtime = runtimeFactory.lastRuntime;
      assert.ok(runtime);

      const firstEventFiber = yield* Stream.runHead(adapter.streamEvents).pipe(Effect.forkChild);
      yield* runtime.emit({
        id: asEventId("evt-native-audio-excluded"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "thread/realtime/outputAudio/delta",
        payload: {
          threadId: "provider-thread-logger",
          audio: {
            data: "AAEC",
            sampleRate: 24_000,
            numChannels: 1,
          },
        },
      } satisfies ProviderEvent);
      yield* runtime.emit({
        id: asEventId("evt-native-log"),
        kind: "notification",
        provider: ProviderDriverKind.make("codex"),
        threadId: asThreadId("thread-logger"),
        createdAt: "2026-01-01T00:00:00.000Z",
        method: "process/stderr",
        message: "native flush test",
      } satisfies ProviderEvent);
      yield* Fiber.join(firstEventFiber);

      yield* Scope.close(scope, Exit.void);
      scopeClosed = true;

      const threadLogPath = path.join(tempDir, "thread-logger.log");
      assert.equal(fs.existsSync(threadLogPath), true);
      const contents = fs.readFileSync(threadLogPath, "utf8");
      assert.match(contents, /NTIVE: .*"message":"native flush test"/);
      assert.doesNotMatch(contents, /thread\/realtime\/outputAudio\/delta/);
    } finally {
      if (!scopeClosed) {
        yield* Scope.close(scope, Exit.void);
      }
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }),
);

it.effect(
  "noteExtensionsChanged reloads MCP servers on live Codex sessions before the next turn and retries after failure",
  () =>
    Effect.gen(function* () {
      const runtimeFactory = makeRuntimeFactory();
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, {
            makeRuntime: runtimeFactory.factory,
          });
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const threadId = asThreadId("thread-mcp-reload");
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          runtimeMode: "full-access",
        });

        const runtime = runtimeFactory.lastRuntime;
        assert.ok(runtime);

        // No reload before noteExtensionsChanged is called.
        yield* adapter.sendTurn({ threadId, input: "first turn", attachments: [] });
        assert.equal(runtime.reloadMcpServersImpl.mock.calls.length, 0);

        // After noteExtensionsChanged, a failed reload logs and keeps the turn going, then retries on the next turn.
        yield* adapter.noteExtensionsChanged!();
        runtime.reloadMcpServersImpl.mockRejectedValueOnce(new Error("temporary reload error"));
        yield* adapter.sendTurn({ threadId, input: "second turn", attachments: [] });
        assert.equal(runtime.reloadMcpServersImpl.mock.calls.length, 1);

        // Retry succeeds and clears staleness so a subsequent turn does not reload again.
        yield* adapter.sendTurn({ threadId, input: "third turn", attachments: [] });
        assert.equal(runtime.reloadMcpServersImpl.mock.calls.length, 2);

        yield* adapter.sendTurn({ threadId, input: "fourth turn", attachments: [] });
        assert.equal(runtime.reloadMcpServersImpl.mock.calls.length, 2);

        // startReview also reloads stale MCP servers before running.
        yield* adapter.noteExtensionsChanged!();
        yield* adapter.startReview!({
          threadId,
          target: { type: "uncommittedChanges" },
        });
        assert.equal(runtime.reloadMcpServersImpl.mock.calls.length, 3);
      }).pipe(Effect.provide(layer));
    }),
);

it.effect(
  "coalesces skills/changed into one live skills/list refresh and invalidates apps on app/list/updated",
  () =>
    Effect.gen(function* () {
      const runtimeFactory = makeRuntimeFactory();
      const skillsUpdates: Array<{
        readonly response: EffectCodexSchema.V2SkillsListResponse;
        readonly cwd: string;
      }> = [];
      let appListInvalidations = 0;
      let extensionInvalidations = 0;

      const layer = Layer.effect(
        CodexAdapter,
        makeCodexAdapter(decodeCodexSettings({}), {
          makeRuntime: runtimeFactory.factory,
          skillsChangedDebounce: "10 millis",
          onSkillsUpdated: (response, cwd) =>
            Effect.sync(() => {
              skillsUpdates.push({ response, cwd });
            }),
          onAppListUpdated: () =>
            Effect.sync(() => {
              appListInvalidations += 1;
            }),
          onExtensionsChanged: () =>
            Effect.sync(() => {
              extensionInvalidations += 1;
            }),
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const threadId = asThreadId("thread-live-extensions");
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          runtimeMode: "full-access",
        });
        const runtime = runtimeFactory.lastRuntime;
        assert.ok(runtime);

        runtime.listSkillsImpl.mockResolvedValue({
          data: [
            {
              cwd: process.cwd(),
              errors: [],
              skills: [
                {
                  name: "my-skill",
                  description: "Updated skill",
                  path: "/tmp/my-skill/SKILL.md",
                  scope: "user",
                  enabled: true,
                },
              ],
            },
          ],
        });

        // A spaced burst of skills/changed notifications (at 0ms, 6ms, 12ms with 10ms debounce)
        // resets the trailing timer and coalesces into one forceReload read after the final event.
        for (let i = 0; i < 3; i += 1) {
          yield* runtime.emit({
            id: EventId.make(`evt-skills-${i}`),
            kind: "notification",
            provider: ProviderDriverKind.make("codex"),
            createdAt: "2026-12-03T00:00:00.000Z",
            threadId,
            method: "skills/changed",
            payload: {},
          });
          if (i < 2) {
            yield* TestClock.adjust("6 millis");
          }
        }
        assert.equal(runtime.listSkillsCalls.length, 0);

        // Wait past the trailing debounce window using TestClock.
        yield* TestClock.adjust("20 millis");
        for (let attempt = 0; attempt < 20 && skillsUpdates.length === 0; attempt += 1) {
          yield* Effect.yieldNow;
        }

        assert.equal(runtime.listSkillsCalls.length, 1);
        assert.deepStrictEqual(runtime.listSkillsCalls[0], {
          cwds: [process.cwd()],
          forceReload: true,
        });
        assert.equal(skillsUpdates.length, 1);
        assert.equal(skillsUpdates[0]?.cwd, process.cwd());
        assert.equal(skillsUpdates[0]?.response.data[0]?.skills[0]?.name, "my-skill");

        // app/list/updated triggers the app-cache invalidation callback.
        yield* runtime.emit({
          id: EventId.make("evt-apps-updated"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          createdAt: "2026-12-03T00:00:01.000Z",
          threadId,
          method: "app/list/updated",
          payload: { data: [] },
        });
        for (let attempt = 0; attempt < 20 && appListInvalidations === 0; attempt += 1) {
          yield* Effect.yieldNow;
        }
        assert.equal(appListInvalidations, 1);

        // noteExtensionsChanged notifies extension invalidation and refreshes skills on the open session.
        yield* adapter.noteExtensionsChanged!();
        assert.equal(extensionInvalidations, 1);
        yield* TestClock.adjust("50 millis");
        for (let attempt = 0; attempt < 20 && skillsUpdates.length < 2; attempt += 1) {
          yield* Effect.yieldNow;
        }
        assert.equal(runtime.listSkillsCalls.length, 2);
        assert.equal(skillsUpdates.length, 2);
      }).pipe(Effect.provide(layer));
    }),
);

function traceStandbyDecisions() {
  const spans: Tracer.NativeSpan[] = [];
  const tracer = Tracer.make({
    span: (options) => {
      const span = new Tracer.NativeSpan(options);
      if (options.name === "CodexAdapter.startSession") spans.push(span);
      return span;
    },
  });
  return {
    tracer,
    decisions: () =>
      spans.map(({ attributes }) => [
        attributes.get("codex.standby_decision"),
        attributes.get("codex.standby_reason"),
      ]),
  };
}

it.effect(
  "warmUpStandby pre-initializes without starting a thread and startSession adopts or discards it",
  () =>
    Effect.gen(function* () {
      const { tracer, decisions } = traceStandbyDecisions();
      const runtimeFactory = makeRuntimeFactory();
      const layer = Layer.effect(
        CodexAdapter,
        makeCodexAdapter(decodeCodexSettings({}), {
          makeRuntime: runtimeFactory.factory,
        }),
      ).pipe(
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const threadA = asThreadId("thread-standby-adopt");
        const threadB = asThreadId("thread-standby-discard");

        // Warm up draft thread A: initializes without calling start() (`thread/start`).
        yield* adapter.warmUpStandby!({
          provider: ProviderDriverKind.make("codex"),
          threadId: threadA,
          cwd: process.cwd(),
          runtimeMode: "full-access",
          agentPages: true,
        });
        for (
          let attempt = 0;
          attempt < 20 &&
          (runtimeFactory.lastRuntime?.initializeOnlyImpl.mock.calls.length ?? 0) === 0;
          attempt += 1
        ) {
          yield* Effect.yieldNow;
        }
        assert.equal(runtimeFactory.factory.mock.calls.length, 1);
        const standbyRuntime = runtimeFactory.lastRuntime;
        assert.ok(standbyRuntime);
        assert.equal(standbyRuntime.initializeOnlyImpl.mock.calls.length, 1);
        assert.equal(standbyRuntime.startImpl.mock.calls.length, 0);

        // Sending on thread A with matching launch options adopts the standby runtime.
        const session = yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: threadA,
          cwd: process.cwd(),
          runtimeMode: "full-access",
          agentPages: true,
          modelSelection: {
            instanceId: ProviderInstanceId.make("codex"),
            model: "gpt-6.1-sol",
          },
        });
        assert.equal(runtimeFactory.factory.mock.calls.length, 1);
        assert.equal(standbyRuntime.startImpl.mock.calls.length, 1);
        assert.equal(standbyRuntime.startImpl.mock.calls[0]?.[0]?.model, "gpt-6.1-sol");
        assert.equal(session.model, "gpt-6.1-sol");

        const resume = {
          threadId: asThreadId("idle-resume"),
          cwd: process.cwd(),
          runtimeMode: "full-access" as const,
          resumeCursor: { threadId: "saved-conversation" },
        };
        yield* adapter.warmUpStandby!({ ...resume, poolOnly: true });
        assert.equal(runtimeFactory.factory.mock.calls.length, 1);
        yield* adapter.warmUpStandby!(resume);
        assert.equal((yield* adapter.startSession(resume)).standbyAdopted, true);
        assert.equal(runtimeFactory.factory.mock.calls.length, 2);
        const resumed = runtimeFactory.lastRuntime!;
        assert.equal(resumed.initializeOnlyImpl.mock.calls.length, 1);
        assert.deepEqual(resumed.startImpl.mock.calls[0]?.[0]?.resumeCursor, resume.resumeCursor);

        // Standby on thread B is discarded when extensions change before startSession.
        yield* adapter.warmUpStandby!({
          provider: ProviderDriverKind.make("codex"),
          threadId: threadB,
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        for (
          let attempt = 0;
          attempt < 20 && runtimeFactory.factory.mock.calls.length < 3;
          attempt += 1
        ) {
          yield* Effect.yieldNow;
        }
        assert.equal(runtimeFactory.factory.mock.calls.length, 3);
        yield* adapter.noteExtensionsChanged!();
        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId: threadB,
          cwd: process.cwd(),
          runtimeMode: "full-access",
        });
        assert.equal(runtimeFactory.factory.mock.calls.length, 4);

        const draft = { ...resume, threadId: asThreadId("different-options") };
        yield* adapter.warmUpStandby!(draft);
        yield* Effect.yieldNow;
        const cold = yield* adapter.startSession({ ...draft, agentPages: true });
        assert.equal(cold.standbyAdopted, false);
        assert.deepEqual(decisions(), [
          ["adopted", undefined],
          ["adopted", undefined],
          ["miss_empty", undefined],
          ["miss_mismatch", "launch_options"],
        ]);
      }).pipe(Effect.provide(layer), Effect.withTracer(tracer));
    }),
);

it.effect(
  "records Codex main, late, subagent, and prompt-suggestion token deltas while skipping resume replays",
  () =>
    Effect.gen(function* () {
      const recorded: Array<TokenUsageTelemetrySample> = [];
      const runtimeFactory = makeScopedRuntimeFactory();
      const telemetryLayer = Layer.succeed(TokenUsageTelemetry, {
        captureConsent: () => 0,
        record: (sample, consent) => {
          if (consent !== null) recorded.push(sample);
        },
        flush: Effect.void,
      });
      const layer = Layer.effect(
        CodexAdapter,
        Effect.gen(function* () {
          const codexConfig = decodeCodexSettings({});
          return yield* makeCodexAdapter(codexConfig, {
            makeRuntime: runtimeFactory.factory,
            promptSuggestions: {
              shouldSuggest: Effect.succeed(true),
              effortFor: () => Effect.succeed(undefined),
            },
          });
        }),
      ).pipe(
        Layer.provide(telemetryLayer),
        Layer.provideMerge(ServerConfig.layerTest(process.cwd(), process.cwd())),
        Layer.provideMerge(ServerSettingsService.layerTest()),
        Layer.provideMerge(providerSessionDirectoryTestLayer),
        Layer.provideMerge(NodeServices.layer),
      );

      yield* Effect.gen(function* () {
        const adapter = yield* CodexAdapter;
        const threadId = asThreadId("thread-codex-tokens");
        const emittedEvents: Array<string> = [];
        const suggestionDone = yield* Deferred.make<void>();
        const collector = yield* adapter.streamEvents.pipe(
          Stream.runForEach((event) =>
            Effect.gen(function* () {
              emittedEvents.push(event.type);
              if (event.type === "turn.prompt-suggestion.updated") {
                yield* Deferred.succeed(suggestionDone, undefined);
              }
            }),
          ),
          Effect.forkChild,
        );

        yield* adapter.startSession({
          provider: ProviderDriverKind.make("codex"),
          threadId,
          cwd: process.cwd(),
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.3-codex"),
          runtimeMode: "full-access",
        });
        const runtime = runtimeFactory.lastRuntime;
        assert.ok(runtime);
        runtime.sampleThreadEffect = (input) =>
          Effect.succeed({
            responseId: "sample-tokens-1",
            sourceTurnId: input.expectedTurnId,
            text: '"Run the tests."',
            inputTokens: 150,
            cachedInputTokens: 50,
            outputTokens: 20,
          });

        // 1. Replayed historical token usage on resume before any local turn (including two
        // increasing notifications and an out-of-order older notification) -> baseline only, never counted.
        yield* runtime.emit({
          id: asEventId("evt-codex-resume-replay-1"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          turnId: asTurnId("historical-turn-1"),
          createdAt: "2026-01-01T00:00:00.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "provider-thread-codex-tokens",
            turnId: "historical-turn-1",
            tokenUsage: {
              total: {
                inputTokens: 6_000,
                cachedInputTokens: 2_000,
                cacheWriteInputTokens: 0,
                outputTokens: 300,
                reasoningOutputTokens: 50,
                totalTokens: 6_300,
              },
              last: {
                inputTokens: 6_000,
                cachedInputTokens: 2_000,
                cacheWriteInputTokens: 0,
                outputTokens: 300,
                reasoningOutputTokens: 50,
                totalTokens: 6_300,
              },
            },
          },
        } satisfies ProviderEvent);
        yield* runtime.emit({
          id: asEventId("evt-codex-resume-replay-2"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          turnId: asTurnId("historical-turn-2"),
          createdAt: "2026-01-01T00:00:00.100Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "provider-thread-codex-tokens",
            turnId: "historical-turn-2",
            tokenUsage: {
              total: {
                inputTokens: 10_000,
                cachedInputTokens: 4_000,
                cacheWriteInputTokens: 100,
                outputTokens: 500,
                reasoningOutputTokens: 100,
                totalTokens: 10_500,
              },
              last: {
                inputTokens: 4_000,
                cachedInputTokens: 2_000,
                cacheWriteInputTokens: 100,
                outputTokens: 200,
                reasoningOutputTokens: 50,
                totalTokens: 4_200,
              },
            },
          },
        } satisfies ProviderEvent);
        // Out-of-order older replay must NOT rewind the high-water baseline.
        yield* runtime.emit({
          id: asEventId("evt-codex-resume-replay-stale"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          turnId: asTurnId("historical-turn-1"),
          createdAt: "2026-01-01T00:00:00.200Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "provider-thread-codex-tokens",
            turnId: "historical-turn-1",
            tokenUsage: {
              total: {
                inputTokens: 6_000,
                cachedInputTokens: 2_000,
                cacheWriteInputTokens: 0,
                outputTokens: 300,
                reasoningOutputTokens: 50,
                totalTokens: 6_300,
              },
              last: {
                inputTokens: 6_000,
                cachedInputTokens: 2_000,
                cacheWriteInputTokens: 0,
                outputTokens: 300,
                reasoningOutputTokens: 50,
                totalTokens: 6_300,
              },
            },
          },
        } satisfies ProviderEvent);

        // 2. Local turn starts, gets rerouted to another model, completes BEFORE its late tokenUsage arrives,
        // and triggers sampleThread.
        const turn = yield* adapter.sendTurn({
          threadId,
          input: "hello",
          suggestNextMessage: true,
          suggestionReady: Effect.succeed(true),
        });
        yield* runtime.emit({
          id: asEventId("evt-codex-reroute"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          turnId: turn.turnId,
          createdAt: "2026-01-01T00:00:00.500Z",
          method: "model/rerouted",
          payload: {
            threadId: "provider-thread-codex-tokens",
            turnId: turn.turnId,
            fromModel: "gpt-5.3-codex",
            toModel: "gpt-5.4",
            reason: "highRiskCyberActivity",
          },
        } satisfies ProviderEvent);
        yield* runtime.emit({
          id: asEventId("evt-codex-turn-done"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          turnId: turn.turnId,
          createdAt: "2026-01-01T00:00:01.000Z",
          method: "turn/completed",
          payload: {
            threadId: "provider-thread-codex-tokens",
            turn: { id: turn.turnId, items: [], status: "completed", error: null },
          },
        } satisfies ProviderEvent);
        yield* Deferred.await(suggestionDone);

        // Late token usage for the just-completed local turn IS counted as delta over resume baseline
        // (including cacheWriteInputTokens) and attributed to the rerouted model.
        yield* runtime.emit({
          id: asEventId("evt-codex-late-usage"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          turnId: turn.turnId,
          createdAt: "2026-01-01T00:00:02.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "provider-thread-codex-tokens",
            turnId: turn.turnId,
            tokenUsage: {
              total: {
                inputTokens: 10_400,
                cachedInputTokens: 4_100,
                cacheWriteInputTokens: 140,
                outputTokens: 580,
                reasoningOutputTokens: 120,
                totalTokens: 10_980,
              },
              last: {
                inputTokens: 400,
                cachedInputTokens: 100,
                cacheWriteInputTokens: 40,
                outputTokens: 80,
                reasoningOutputTokens: 20,
                totalTokens: 480,
              },
            },
          },
        } satisfies ProviderEvent);

        // Duplicate identical cumulative total produces zero delta.
        yield* runtime.emit({
          id: asEventId("evt-codex-dup-usage"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          turnId: turn.turnId,
          createdAt: "2026-01-01T00:00:03.000Z",
          method: "thread/tokenUsage/updated",
          payload: {
            threadId: "provider-thread-codex-tokens",
            turnId: turn.turnId,
            tokenUsage: {
              total: {
                inputTokens: 10_400,
                cachedInputTokens: 4_100,
                cacheWriteInputTokens: 140,
                outputTokens: 580,
                reasoningOutputTokens: 120,
                totalTokens: 10_980,
              },
              last: {
                inputTokens: 400,
                cachedInputTokens: 100,
                cacheWriteInputTokens: 40,
                outputTokens: 80,
                reasoningOutputTokens: 20,
                totalTokens: 480,
              },
            },
          },
        } satisfies ProviderEvent);

        // 3. Child subagent metadata + internal subagent/tokenUsage/updated is recorded under child model
        // without emitting a parent thread.token-usage.updated event.
        for (let i = 0; i < 10; i += 1) {
          yield* Effect.yieldNow;
        }
        const tokenEventsBeforeChild = emittedEvents.filter(
          (type) => type === "thread.token-usage.updated",
        ).length;
        assert.ok(tokenEventsBeforeChild > 0);
        yield* runtime.emit({
          id: asEventId("evt-codex-child-meta"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "provider-thread-codex-tokens",
          createdAt: "2026-01-01T00:00:04.000Z",
          method: "subagent/status/changed",
          payload: {
            agentThreadId: "child-codex-thread-1",
            model: "gpt-5.3-codex-spark",
          },
        } satisfies ProviderEvent);
        yield* runtime.emit({
          id: asEventId("evt-codex-child-usage"),
          kind: "notification",
          provider: ProviderDriverKind.make("codex"),
          threadId,
          providerThreadId: "child-codex-thread-1",
          turnId: turn.turnId,
          createdAt: "2026-01-01T00:00:05.000Z",
          method: "subagent/tokenUsage/updated",
          payload: {
            threadId: "child-codex-thread-1",
            turnId: "child-turn-1",
            tokenUsage: {
              total: {
                inputTokens: 600,
                cachedInputTokens: 200,
                outputTokens: 90,
                reasoningOutputTokens: 15,
                totalTokens: 690,
              },
              last: {
                inputTokens: 600,
                cachedInputTokens: 200,
                outputTokens: 90,
                reasoningOutputTokens: 15,
                totalTokens: 690,
              },
            },
          },
        } satisfies ProviderEvent);

        for (let i = 0; i < 10; i += 1) {
          yield* Effect.yieldNow;
        }
        yield* Fiber.interrupt(collector);

        assert.equal(
          emittedEvents.filter((type) => type === "thread.token-usage.updated").length,
          tokenEventsBeforeChild,
        );

        assert.deepStrictEqual(recorded, [
          {
            provider: "codex",
            model: "gpt-5.3-codex",
            totals: {
              uncachedInputTokens: 100,
              cachedInputTokens: 50,
              cacheCreationTokens: 0,
              outputTokens: 20,
              reasoningTokens: 0,
            },
          },
          {
            provider: "codex",
            model: "gpt-5.4",
            totals: {
              uncachedInputTokens: 260,
              cachedInputTokens: 100,
              cacheCreationTokens: 40,
              outputTokens: 80,
              reasoningTokens: 20,
            },
          },
          {
            provider: "codex",
            model: "gpt-5.3-codex-spark",
            totals: {
              uncachedInputTokens: 400,
              cachedInputTokens: 200,
              cacheCreationTokens: 0,
              outputTokens: 90,
              reasoningTokens: 15,
            },
          },
        ]);
      }).pipe(Effect.provide(layer));
    }),
);
