import { describe, expect, it } from "@effect/vitest";
import {
  type AgentThreadsMode,
  EMPTY_AGENT_REQUEST_STATE,
  type ModelSelection,
  EnvironmentId,
  type PeerDescriptor,
  EMPTY_CHILD_REQUEST_STATE,
  MessageId,
  OutsideAgentConnectionId,
  type OrchestrationChildRequest,
  type OrchestrationCommand,
  type OrchestrationMessage,
  type OrchestrationReadModel,
  type OrchestrationThread,
  type OrchestrationThreadShell,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type RemoteChildThread,
  type ServerProvider,
  SideTurnId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import type { ChatFinderShape } from "../chatReads/ChatFinder.ts";
import type { ChatReader } from "../chatReads/ChatReadGate.ts";
import { type McpInvocationScope, mcpSessionRegistry } from "./McpSessionRegistry.ts";
import { makeRoomRequestRegistry } from "./roomRequests.ts";
import { roomToolsFor, THREAD_TOOL_NAMES } from "./roomToolAccess.ts";
import { linkMessageId, linkThreadId } from "../links/linkIds.ts";
import { decideThreadActionReview } from "../orchestration/threadActionDecisions.ts";
import { peerSenderSession, QUIET_NOTE_WITHHELD } from "../orchestration/peerMessageDecisions.ts";
import { derivedUuid } from "../orchestration/childRequestIds.ts";
import {
  OrchestrationCommandInvariantError,
  OrchestrationCommandPreviouslyRejectedError,
} from "../orchestration/Errors.ts";
import {
  makeThreadToolHandlers,
  type ThreadToolDeps,
  type ThreadToolLinks,
  type ThreadToolMoves,
} from "./threadToolHandlers.ts";

const PROJECT = ProjectId.make("project-1");
const PARENT = ThreadId.make("0f8f5a52-4d0e-4c1b-9d56-1e7c1f9b7a01");
const CHILD = ThreadId.make("5b7e9c1d-3f2a-4e6b-8d0c-1a2b3c4d5e6f");
const STRANGER = ThreadId.make("9c8b7a6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d");
const TURN = TurnId.make("turn-1");
const AT = "2026-10-04T10:00:00.000Z";
const HEAD = "c".repeat(40);

const provider = (
  instanceId: string,
  driver: string,
  patch: Partial<ServerProvider> = {},
): ServerProvider =>
  ({
    instanceId: ProviderInstanceId.make(instanceId),
    driver: ProviderDriverKind.make(driver),
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated", type: "chatgpt", label: "ChatGPT Pro Subscription" },
    models: [{ slug: `${instanceId}-model`, name: `${instanceId} model`, isCustom: false }],
    ...patch,
  }) as unknown as ServerProvider;

/** Codex's reasoning levels, as its model picker lists them. */
const CODEX_REASONING = {
  optionDescriptors: [
    {
      id: "reasoningEffort",
      label: "Reasoning",
      type: "select",
      options: [
        { id: "low", label: "Low", isDefault: true },
        { id: "medium", label: "Medium" },
        { id: "high", label: "High" },
        { id: "xhigh", label: "Extra High" },
      ],
    },
  ],
};

const PROVIDERS = [
  provider("codex", "codex", {
    models: [
      { slug: "gpt-6-astra", name: "GPT-6 Astra", isCustom: false, capabilities: null },
      { slug: "gpt-6.1-sol", name: "GPT-6.1 Sol", isCustom: false, capabilities: CODEX_REASONING },
    ] as never,
  }),
  provider("claudeAgent", "claudeAgent", {
    models: [
      {
        slug: "claudeAgent-model",
        name: "claudeAgent model",
        isCustom: false,
        // Ultracode is a switch of its own, no longer an effort level.
        capabilities: {
          optionDescriptors: [
            {
              id: "effort",
              label: "Effort",
              type: "select",
              options: [
                { id: "high", label: "High", isDefault: true },
                { id: "xhigh", label: "Extra High" },
              ],
            },
            { id: "ultracode", label: "Ultracode", type: "boolean" },
          ],
        },
      },
    ] as never,
  }),
  provider("claudeApi", "claudeAgent", {
    auth: { status: "authenticated", type: "apiKey", label: "API key" },
  }),
  // A gateway-sized list: more models than thread_agents shows at once.
  provider("cursor", "cursor", {
    models: [
      { slug: "cursor-model", name: "cursor model", isCustom: false },
      ...Array.from({ length: 14 }, (_, index) => ({
        slug: `cursor-extra-${index}`,
        name: `Cursor extra ${index}`,
        isCustom: false,
      })),
    ] as never,
  }),
];

/** The calling thread: Codex, working in its own turn, no family yet. */
const makeThread = (patch: Partial<OrchestrationThread> = {}): OrchestrationThread =>
  ({
    id: PARENT,
    projectId: PROJECT,
    title: "Parent",
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6-astra" },
    runtimeMode: "auto-accept-edits",
    interactionMode: "default",
    participants: [],
    session: {
      threadId: PARENT,
      status: "running",
      providerName: "codex",
      runtimeMode: "auto-accept-edits",
      participantId: null,
      activeTurnId: TURN,
      lastError: null,
      updatedAt: AT,
    },
    latestTurn: null,
    agentRequests: EMPTY_AGENT_REQUEST_STATE,
    childRequests: EMPTY_CHILD_REQUEST_STATE,
    parentThreadId: null,
    attachedToParent: false,
    archivedAt: null,
    messages: [],
    activities: [],
    proposedPlans: [],
    queuedFollowUps: [],
    effectiveCwd: null,
    worktreePath: "/checkout",
    branch: "main",
    ...patch,
  }) as unknown as OrchestrationThread;

/** One of the parent's threads, idle. */
const makeChild = (patch: Partial<OrchestrationThread> = {}): OrchestrationThread =>
  makeThread({
    id: CHILD,
    title: "Child",
    parentThreadId: PARENT,
    attachedToParent: true,
    session: null,
    worktreePath: "/worktrees/child",
    ...patch,
  });

const shellOf = (thread: OrchestrationThread): OrchestrationThreadShell =>
  ({
    ...thread,
    createdAt: AT,
    updatedAt: AT,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
    pendingChildApproval: false,
    awaitedChildThreadCount: 0,
    doneOverride: null,
    // Every real thread carries it (decoding defaults it); some fixtures leave it out.
    linkedPullRequests: (thread as Partial<OrchestrationThread>).linkedPullRequests ?? [],
  }) as unknown as OrchestrationThreadShell;

const mainCaller = (): McpInvocationScope => ({
  threadId: PARENT,
  sessionKey: PARENT,
  participantId: null,
  generation: 1,
  agentId: "agent-test",
  browser: true,
  pages: true,
  commands: false,
  device: false,
  computer: false,
  roomTools: new Set(roomToolsFor(undefined)),
});

/**
 * The thread tools over fakes: an engine that records commands and, for a
 * start, records the requests the way the decider would, a git that knows
 * one repository, and a project of threads.
 */
const makeTools = (options: {
  readonly engine?: ThreadToolDeps["engine"];
  readonly providers?: ReadonlyArray<ServerProvider>;
  readonly dispatchError?: OrchestrationCommandInvariantError;
  /** A concurrent operation updates the caller between two snapshots. */
  readonly callerAfterRead?: OrchestrationThread;
  readonly caller?: OrchestrationThread;
  readonly others?: ReadonlyArray<OrchestrationThread>;
  readonly mode?: AgentThreadsMode;
  readonly gitRepository?: boolean;
  readonly links?: ThreadToolLinks;
  readonly userDefault?: ModelSelection;
  /** "Threads can share a checkout" (default off, as the setting is). */
  readonly shareWorktrees?: boolean;
  /** The branch checked out in a folder; any other folder has none. */
  readonly branches?: Readonly<Record<string, string>>;
  readonly moves?: ThreadToolMoves;
  /** The project's lead chat. */
  readonly leadThreadId?: ThreadId;
  readonly chats?: ChatFinderShape;
}) =>
  Effect.gen(function* () {
    let caller = options.caller ?? makeThread();
    const others = new Map((options.others ?? []).map((thread) => [thread.id, thread]));
    const dispatched: OrchestrationCommand[] = [];
    const read = (threadId: ThreadId) => (threadId === caller.id ? caller : others.get(threadId));
    const handlers = makeThreadToolHandlers({
      engine: options.engine ?? {
        dispatch: (command) =>
          options.dispatchError
            ? Effect.fail(options.dispatchError)
            : Effect.sync(() => {
                dispatched.push(command);
                if (command.type === "thread.child.start") {
                  const open = command.children.map((child): OrchestrationChildRequest => ({
                    requestId: child.requestId,
                    batchId: command.batchId,
                    kind: "start",
                    from: command.from,
                    callerTurnId: command.callerTurnId,
                    deliveryEpoch: 0,
                    status: command.mode === "ask" ? "awaiting_user" : "starting",
                    childThreadId: child.childThreadId,
                    childMessageId: child.childMessageId,
                    launch: child.launch,
                    createdAt: command.createdAt,
                  }));
                  caller = {
                    ...caller,
                    childRequests: {
                      ...caller.childRequests,
                      open: [...caller.childRequests.open, ...open],
                    },
                  };
                }
                return { sequence: dispatched.length };
              }),
      },
      readThread: (threadId) =>
        Effect.sync(() => {
          const result = read(threadId);
          if (threadId === caller.id && options.callerAfterRead) caller = options.callerAfterRead;
          return result;
        }),
      readThreadState: (threadId) => Effect.sync(() => read(threadId)),
      readThreadShell: (threadId) =>
        Effect.sync(() => {
          const thread = read(threadId);
          return thread !== undefined ? shellOf(thread) : undefined;
        }),
      listProjectThreads: () =>
        Effect.sync(() =>
          [caller, ...others.values()]
            .filter((thread) => thread.projectId === PROJECT)
            .map(shellOf),
        ),
      listArchiveCandidates: () => Effect.succeed([...others.values()].map(shellOf)),
      readProject: () =>
        Effect.succeed({
          kind: "workspace" as const,
          workspaceRoot: "/project",
          leadThreadId: options.leadThreadId ?? null,
        }),
      providers: Effect.succeed(options.providers ?? PROVIDERS),
      userDefaultModel: Effect.succeed(options.userDefault ?? null),
      threadsMode: Effect.succeed(options.mode ?? "auto"),
      shareWorktrees: Effect.succeed(options.shareWorktrees ?? false),
      git: {
        execute: (input) =>
          Effect.succeed({
            exitCode: (options.gitRepository === false ||
            (input.args[0] === "symbolic-ref" && options.branches?.[input.cwd] === undefined)
              ? 128
              : 0) as never,
            stdout: input.args.includes("--is-inside-work-tree")
              ? "true\n"
              : input.args.includes("--git-common-dir")
                ? "/project/.git\n"
                : input.args.includes("--show-toplevel")
                  ? `${input.cwd}\n`
                  : input.args[0] === "symbolic-ref"
                    ? `${options.branches?.[input.cwd] ?? ""}\n`
                    : `${HEAD}\n`,
            stderr:
              options.gitRepository === false ? "fatal: not a git repository (or any parent)" : "",
            stdoutTruncated: false,
            stderrTruncated: false,
          }),
      },
      requests: makeRoomRequestRegistry(yield* Effect.scope),
      ...(options.links !== undefined ? { links: options.links } : {}),
      ...(options.moves !== undefined ? { moves: options.moves } : {}),
      ...(options.chats !== undefined ? { chats: options.chats } : {}),
    });
    return {
      handlers,
      dispatched,
      caller: () => caller,
      setCaller: (next: OrchestrationThread) => {
        caller = next;
      },
      setOther: (next: OrchestrationThread) => {
        others.set(next.id, next);
      },
    };
  });

const ofType = <T extends OrchestrationCommand["type"]>(
  dispatched: ReadonlyArray<OrchestrationCommand>,
  type: T,
) =>
  dispatched.filter(
    (command): command is Extract<OrchestrationCommand, { type: T }> => command.type === type,
  );

const oneThread = { threads: [{ title: "Check the migration", prompt: "Is it safe?" }] };

describe("thread tool access", () => {
  it.effect(
    "withholds an existing quiet inbox after its recipient becomes attached, gains an outside limit, or is read by another participant",
    () =>
      Effect.gen(function* () {
        const note = {
          requestId: "note",
          senderThreadId: STRANGER,
          targetThreadId: PARENT,
          senderTitle: "Source",
          message: "For the original recipient",
          mode: "quiet" as const,
          ceiling: { runtimeMode: "full-access" as const, interactionMode: "default" as const },
          createdAt: AT,
        };
        const caller = makeThread({ peerMessages: { pending: [], receipts: [], inbox: [note] } });
        const tools = yield* makeTools({ caller });
        expect((yield* tools.handlers.thread_peer_inbox(mainCaller(), {})).notes).toEqual([
          {
            requestId: note.requestId,
            senderThreadId: note.senderThreadId,
            senderTitle: note.senderTitle,
            message: note.message,
            createdAt: note.createdAt,
          },
        ]);
        for (const scope of [
          { ...mainCaller(), participantId: ThreadParticipantId.make("guest") },
          { ...mainCaller(), outsideLimit: { names: [], projectIds: null } },
        ]) {
          expect(yield* tools.handlers.thread_peer_inbox(scope, {})).toMatchObject({
            outcome: "not_allowed",
            notes: [],
          });
        }
        tools.setCaller({ ...caller, attachedToParent: true, parentThreadId: STRANGER });
        expect(yield* tools.handlers.thread_peer_inbox(mainCaller(), {})).toMatchObject({
          outcome: "not_allowed",
          notes: [],
        });
        tools.setCaller({ ...caller, participants: SOL_ROOM.participants });
        expect(yield* tools.handlers.thread_peer_inbox(mainCaller(), {})).toMatchObject({
          outcome: "not_allowed",
          notes: [],
        });
        tools.setCaller({
          ...caller,
          outsideWork: [{ participantId: null, connections: [], since: AT, version: 1 }],
        });
        expect(yield* tools.handlers.thread_peer_inbox(mainCaller(), {})).toMatchObject({
          outcome: "not_allowed",
          notes: [],
        });
      }),
  );
  it.effect("requires a session-scoped connection for peer requests and inbox reads", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({});
      const folderScope = { ...mainCaller(), toolDirectory: "/shared-checkout" };
      expect(
        (yield* tools.handlers.thread_peer_send(folderScope, {
          threadId: STRANGER,
          message: "FYI",
        })).outcome,
      ).toBe("not_allowed");
      expect((yield* tools.handlers.thread_peer_inbox(folderScope, {})).outcome).toBe(
        "not_allowed",
      );
      expect(tools.dispatched).toHaveLength(0);
    }),
  );
  it("never lists the thread tools for a side runtime", () => {
    for (const kind of ["ask", "review"] as const) {
      expect(roomToolsFor(kind).some((tool) => tool.startsWith("thread_"))).toBe(false);
    }
    expect(THREAD_TOOL_NAMES.every((tool) => roomToolsFor(undefined).includes(tool))).toBe(true);
  });

  it.effect("refuses a side runtime that calls one anyway", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({});
      const side: McpInvocationScope = {
        ...mainCaller(),
        side: { sideTurnId: SideTurnId.make("11111111-2222-4333-8444-555555555555"), kind: "ask" },
      };
      const result = yield* tools.handlers.thread_start(side, oneThread);
      expect(result.outcome).toBe("not_allowed");
      expect(tools.dispatched).toHaveLength(0);
    }),
  );

  it.effect("answers `off` from every tool when the setting is off", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ mode: "off" });
      const scope = mainCaller();
      const outcomes = [
        (yield* tools.handlers.thread_agents(scope)).outcome,
        (yield* tools.handlers.thread_start(scope, oneThread)).outcome,
        (yield* tools.handlers.thread_list(scope, {})).outcome,
        (yield* tools.handlers.thread_read(scope, { threadId: CHILD })).outcome,
        (yield* tools.handlers.thread_send(scope, { threadId: CHILD, message: "more" })).outcome,
        (yield* tools.handlers.thread_stop(scope, { threadId: CHILD })).outcome,
      ];
      expect(outcomes).toEqual(["off", "off", "off", "off", "off", "off"]);
      expect(tools.dispatched).toHaveLength(0);
    }),
  );
});

describe("thread_agents", () => {
  it.effect("explains why a ready community agent cannot take a child thread", () =>
    Effect.gen(function* () {
      const instanceId = "acp_cline";
      const tools = yield* makeTools({
        providers: [
          ...PROVIDERS,
          provider(instanceId, "acpRegistry", {
            displayName: "Cline",
            auth: { status: "unknown" },
          }),
        ],
      });
      const listed = yield* tools.handlers.thread_agents(mainCaller(), { instanceId });
      const start = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [
          {
            title: "Check",
            prompt: "Check the migration.",
            agent: { instanceId, model: "acp_cline-model" },
          },
        ],
      });

      const reason = "it is ready, but Threadlines can't verify its sign-in";
      expect(listed.agents).toEqual([]);
      expect(listed.unavailable).toEqual([{ instanceId, name: "Cline", reason }]);
      expect(start.outcome).toBe("unavailable_agent");
      expect(start.detail).toContain(reason);
      expect(tools.dispatched).toHaveLength(0);
    }),
  );

  it.effect("lists ready plan-billed providers and says why the others are out", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ caller: makeThread({ interactionMode: "plan" }) });
      const result = yield* tools.handlers.thread_agents(mainCaller());

      expect(result.agents.map((agent) => agent.instanceId)).toEqual(["codex", "claudeAgent"]);
      expect(result.unavailable.map((entry) => entry.instanceId)).toEqual(["claudeApi", "cursor"]);
      expect(result.yours).toEqual({ instanceId: "codex", model: "gpt-6-astra" });
    }),
  );
});

describe("thread_start", () => {
  it.effect("starts threads at once in auto mode, each in a worktree off the caller's commit", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ mode: "auto" });
      const result = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [
          { title: "Check the migration", prompt: "Is it safe?" },
          {
            title: "Write the docs",
            prompt: "Document the flag.",
            agent: { instanceId: "claudeAgent", model: "claudeAgent-model" },
            runSetup: false,
          },
        ],
      });

      expect(result.outcome).toBe("started");
      expect(result.detail).toContain("end your turn");
      const [start] = ofType(tools.dispatched, "thread.child.start");
      expect(start).toMatchObject({
        threadId: PARENT,
        mode: "auto",
        callerTurnId: TURN,
        from: { participantId: null },
        commandId: `server:child-request:${start!.batchId}:start`,
      });
      expect(start!.children.map((child) => child.launch)).toEqual([
        {
          title: "Check the migration",
          prompt: "Is it safe?",
          modelSelection: { instanceId: "codex", model: "gpt-6-astra" },
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          reportBack: true,
          runSetup: true,
          workspace: { kind: "worktree", projectCwd: "/project", baseRef: HEAD },
        },
        expect.objectContaining({
          modelSelection: { instanceId: "claudeAgent", model: "claudeAgent-model" },
          runSetup: false,
        }),
      ]);
      expect(result.threads?.map((thread) => thread.threadId)).toEqual(
        start!.children.map((child) => child.childThreadId),
      );
    }),
  );

  it.effect("answers a retried call with the first call's threads and no second command", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({});
      const five = {
        threads: Array.from({ length: 5 }, (_, index) => ({
          title: `Part ${index + 1}`,
          prompt: `Do part ${index + 1}.`,
        })),
      };
      const first = yield* tools.handlers.thread_start(mainCaller(), five);
      // The five it started used up the per-message budget; a retry is not a new ask.
      const retry = yield* tools.handlers.thread_start(mainCaller(), five);

      expect(first.outcome).toBe("started");
      expect(retry.outcome).toBe("started");
      expect(retry.threads?.map((thread) => thread.threadId)).toEqual(
        first.threads?.map((thread) => thread.threadId),
      );
      expect(ofType(tools.dispatched, "thread.child.start")).toHaveLength(1);
    }),
  );

  it.effect("refuses agents billed per use or unable to plan when the caller plans", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ caller: makeThread({ interactionMode: "plan" }) });
      const perUse = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [
          {
            title: "One",
            prompt: "First.",
            agent: { instanceId: "claudeApi", model: "claudeApi-model" },
          },
        ],
      });
      const noPlan = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [
          {
            title: "One",
            prompt: "First.",
            agent: { instanceId: "cursor", model: "cursor-model" },
          },
        ],
      });

      expect(perUse.outcome).toBe("unavailable_agent");
      expect(perUse.detail).toContain("per use");
      expect(noPlan.outcome).toBe("unavailable_agent");
      expect(noPlan.detail).toContain("plan mode");
      expect(tools.dispatched).toHaveLength(0);
    }),
  );

  it.effect("shares the project folder when the project has no git repository, and says so", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ gitRepository: false });
      const result = yield* tools.handlers.thread_start(mainCaller(), oneThread);

      expect(result.outcome).toBe("started");
      expect(result.detail).toContain("no git repository");
      expect(
        ofType(tools.dispatched, "thread.child.start")[0]?.children[0]?.launch.workspace,
      ).toEqual({ kind: "project_folder" });
    }),
  );
});

describe("a thread's reasoning", () => {
  it.effect("sets a level the agent names, by id or picker name, or the provider's own", () =>
    Effect.gen(function* () {
      // The user's default for new threads is Sol at Extra High.
      const tools = yield* makeTools({
        userDefault: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-6.1-sol",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
      });
      const start = (reasoning?: string) =>
        tools.handlers.thread_start(mainCaller(), {
          threads: [
            {
              title: `Check ${reasoning ?? "it"}`,
              prompt: "Check it.",
              agent: {
                instanceId: "codex",
                model: "gpt-6.1-sol",
                ...(reasoning !== undefined ? { reasoning } : {}),
              },
            },
          ],
        });

      expect((yield* start()).threads?.[0]?.reasoning).toBe("xhigh");
      expect((yield* start("High")).threads?.[0]?.reasoning).toBe("high");
      const providers = yield* start("default");
      expect(providers.outcome).toBe("started");
      expect(providers.threads?.[0]?.reasoning).toBeUndefined();
      expect(yield* start("ultra")).toMatchObject({
        outcome: "refused",
        detail: `GPT-6.1 Sol has no reasoning level "ultra". Its levels: low, medium, high, xhigh, or "default" for the provider's own.`,
      });
      expect(ofType(tools.dispatched, "thread.child.start")).toHaveLength(3);
    }),
  );
});

describe("depth", () => {
  it.effect("lets an attached child read and list threads but not start, message or stop any", () =>
    Effect.gen(function* () {
      const attached = makeThread({ parentThreadId: STRANGER, attachedToParent: true });
      const tools = yield* makeTools({ caller: attached, others: [makeChild()] });
      const scope = mainCaller();

      expect((yield* tools.handlers.thread_start(scope, oneThread)).outcome).toBe("not_allowed");
      expect(
        (yield* tools.handlers.thread_send(scope, { threadId: CHILD, message: "more" })).outcome,
      ).toBe("not_allowed");
      expect((yield* tools.handlers.thread_stop(scope, { threadId: CHILD })).outcome).toBe(
        "not_allowed",
      );
      expect((yield* tools.handlers.thread_list(scope, { scope: "project" })).outcome).toBe("ok");
      expect((yield* tools.handlers.thread_read(scope, { threadId: CHILD })).outcome).toBe("ok");
      expect(tools.dispatched).toHaveLength(0);
    }),
  );
});

describe("thread_send", () => {
  it.effect("refuses a thread the caller did not start", () =>
    Effect.gen(function* () {
      const stranger = makeChild({ id: STRANGER, parentThreadId: null, attachedToParent: false });
      const tools = yield* makeTools({ others: [stranger] });
      const result = yield* tools.handlers.thread_send(mainCaller(), {
        threadId: STRANGER,
        message: "Do this instead.",
      });

      expect(result.outcome).toBe("not_yours");
      expect(tools.dispatched).toHaveLength(0);
    }),
  );

  it.effect("sends to an idle child and queues behind a busy one", () =>
    Effect.gen(function* () {
      const idle = yield* makeTools({ others: [makeChild()] });
      const sent = yield* idle.handlers.thread_send(mainCaller(), {
        threadId: CHILD,
        message: "Now the tests.",
      });
      const [send] = ofType(idle.dispatched, "thread.child.send");
      expect(sent.outcome).toBe("sent");
      expect(send).toMatchObject({
        threadId: PARENT,
        childThreadId: CHILD,
        text: "Now the tests.",
        commandId: `server:child-request:${send!.requestId}:send`,
      });

      const busyChild = makeChild({
        latestTurn: {
          turnId: TurnId.make("child-turn"),
          state: "running",
          requestedAt: AT,
          startedAt: AT,
          completedAt: null,
          assistantMessageId: null,
        },
      });
      const busy = yield* makeTools({ others: [busyChild] });
      const queued = yield* busy.handlers.thread_send(mainCaller(), {
        threadId: CHILD,
        message: "Now the tests.",
      });
      expect(queued.outcome).toBe("queued");
    }),
  );

  it.effect("steers a busy child, and says whether its running turn took the message", () =>
    Effect.gen(function* () {
      const childTurn = TurnId.make("child-turn");
      const running = makeChild({
        session: { ...makeThread().session!, threadId: CHILD, activeTurnId: childTurn },
      });
      const holding = (messageId: MessageId) =>
        ({ ...running, queuedFollowUps: [{ messageId }] }) as unknown as OrchestrationThread;
      const correction = { threadId: CHILD, message: "Stop, wrong approach." };

      // It goes in a moment after the send.
      const taken = yield* makeTools({ others: [running] });
      const steering = yield* taken.handlers
        .thread_send(mainCaller(), { ...correction, steer: true })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("100 millis");
      const [send] = ofType(taken.dispatched, "thread.child.send");
      expect(send).toMatchObject({ text: correction.message, steer: true });
      taken.setOther(holding(send!.childMessageId));
      yield* TestClock.adjust("1 second");
      taken.setOther({
        ...running,
        messages: [{ id: send!.childMessageId, turnId: childTurn } as OrchestrationMessage],
      });
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(steering)).outcome).toBe("steered");

      // Without `steer` it waits. The same message sent again with it goes in after all.
      const waiting = yield* makeTools({ others: [running] });
      expect((yield* waiting.handlers.thread_send(mainCaller(), correction)).outcome).toBe(
        "queued",
      );
      const [first] = ofType(waiting.dispatched, "thread.child.send");
      expect(first).not.toHaveProperty("steer");
      waiting.setOther(holding(first!.childMessageId));
      waiting.setCaller({
        ...waiting.caller(),
        childRequests: {
          ...EMPTY_CHILD_REQUEST_STATE,
          open: [
            {
              requestId: first!.requestId,
              childThreadId: CHILD,
              childMessageId: first!.childMessageId,
              status: "queued",
            } as OrchestrationChildRequest,
          ],
        },
      });
      const again = yield* waiting.handlers
        .thread_send(mainCaller(), { ...correction, steer: true })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      // The turn never took it: the agent hears that it still waits.
      const left = yield* Fiber.join(again);
      expect(left.outcome).toBe("queued");
      expect(left.detail).toContain("couldn't take your message into its running turn");
      // And it can try again: an earlier refusal never stands in the way.
      const third = yield* waiting.handlers
        .thread_send(mainCaller(), { ...correction, steer: true })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(third);
      expect(waiting.dispatched.map((command) => command.type)).toEqual([
        "thread.child.send",
        "thread.follow-up.send-now",
        "thread.follow-up.send-now",
      ]);
      expect(new Set(waiting.dispatched.map((command) => command.commandId)).size).toBe(3);

      // Stopped while it waited: no reply is promised.
      const stopped = yield* makeTools({ others: [running] });
      const lost = yield* stopped.handlers
        .thread_send(mainCaller(), { ...correction, steer: true })
        .pipe(Effect.forkChild);
      yield* TestClock.adjust("100 millis");
      stopped.setOther({
        ...running,
        messages: [
          {
            id: ofType(stopped.dispatched, "thread.child.send")[0]!.childMessageId,
            turnId: null,
            requestOutcome: "cancelled",
          } as OrchestrationMessage,
        ],
      });
      yield* TestClock.adjust("1 second");
      expect((yield* Fiber.join(lost)).outcome).toBe("refused");
    }),
  );
});

describe("thread_send from the project's lead chat", () => {
  it.effect("requires provider attribution for a lead pass from a folder-scoped connection", () =>
    Effect.gen(function* () {
      const handMade = makeChild({ id: STRANGER, parentThreadId: null, attachedToParent: false });
      const tools = yield* makeTools({ others: [handMade], leadThreadId: PARENT });
      const result = yield* tools.handlers.thread_send(
        { ...mainCaller(), toolDirectory: "/shared-checkout" },
        { threadId: STRANGER, message: "Fix the flaky test." },
      );
      expect(result.outcome).toBe("not_allowed");
      expect(result.detail).toContain("thread_peer_send");
      expect(tools.dispatched).toHaveLength(0);
    }),
  );

  it.effect(
    "refuses a thread another thread owns, and anything from a thread that isn't the lead",
    () =>
      Effect.gen(function* () {
        const owned = makeChild({ id: STRANGER, parentThreadId: ThreadId.make("someone-else") });
        const lead = yield* makeTools({ others: [owned], leadThreadId: PARENT });
        const refused = yield* lead.handlers.thread_send(mainCaller(), {
          threadId: STRANGER,
          message: "Fix it.",
        });
        expect(refused.outcome).toBe("not_yours");
        expect(refused.detail).toContain("Message the thread that started it");

        const handMade = makeChild({ id: STRANGER, parentThreadId: null, attachedToParent: false });
        const plain = yield* makeTools({ others: [handMade] });
        const notLead = yield* plain.handlers.thread_send(mainCaller(), {
          threadId: STRANGER,
          message: "Fix it.",
        });
        expect(notLead.outcome).toBe("not_yours");
        expect(lead.dispatched.length + plain.dispatched.length).toBe(0);
      }),
  );
});

describe("an existing checkout", () => {
  /** A thread the parent started that has finished its work, on its own branch. */
  const coder = (patch: Partial<OrchestrationThread> = {}) =>
    makeChild({
      title: "Coder",
      branch: "feature/retry",
      activities: [],
      proposedPlans: [],
      ...patch,
    });
  const reviewer = {
    title: "Review the retry change",
    prompt: "Review the uncommitted changes.",
    checkout: CHILD,
  };
  const branches = { "/worktrees/child": "feature/retry", "/checkout": "main" };

  it.effect("starts a thread in a finished thread's checkout, with no worktree or setup", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ others: [coder()], shareWorktrees: true, branches });
      const result = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [
          { ...reviewer, runSetup: true, access: "approval-required" },
          oneThread.threads[0]!,
        ],
      });
      const [start] = ofType(tools.dispatched, "thread.child.start");

      expect(result.outcome).toBe("started");
      expect(result.threads?.map((thread) => thread.workspace)).toEqual(["checkout", "worktree"]);
      expect(start?.children[0]?.launch).toMatchObject({
        // The folder and branch as git has them now, saved with the request.
        checkout: {
          threadId: CHILD,
          title: "Coder",
          worktreePath: "/worktrees/child",
          branch: "feature/retry",
        },
        workspace: { kind: "project_folder" },
        runSetup: false,
        // Less than the caller's own access, because it asked for less.
        runtimeMode: "approval-required",
      });
      // The thread beside it still gets a worktree of its own.
      expect(start?.children[1]?.launch).toMatchObject({
        workspace: { kind: "worktree", baseRef: HEAD },
        runSetup: true,
        runtimeMode: "auto-accept-edits",
      });
      expect(start?.children[1]?.launch.checkout).toBeUndefined();
    }),
  );

  it.effect("`self` is the caller's own checkout, and never more access than its own", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ shareWorktrees: true, branches });
      const result = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [{ ...reviewer, checkout: "self", access: "full-access" }],
      });
      const [start] = ofType(tools.dispatched, "thread.child.start");
      expect(start?.children[0]?.launch).toMatchObject({
        checkout: { threadId: PARENT, worktreePath: "/checkout", branch: "main" },
        runtimeMode: "auto-accept-edits",
      });
      // The agent hears what it got, so it doesn't tell the user "full access".
      expect(result.threads?.[0]?.access).toBe("auto-accept-edits");
      expect(result.detail).toContain(
        "'Review the retry change' runs with auto-accept-edits, not full-access",
      );

      // In the project folder itself, there is no worktree to name.
      const inProject = yield* makeTools({
        caller: makeThread({ worktreePath: null }),
        shareWorktrees: true,
      });
      yield* inProject.handlers.thread_start(mainCaller(), {
        threads: [{ ...reviewer, checkout: "self" }],
      });
      expect(
        ofType(inProject.dispatched, "thread.child.start")[0]?.children[0]?.launch.checkout,
      ).toEqual({ threadId: PARENT, title: "Parent", worktreePath: null, branch: null });
    }),
  );

  it.effect("is refused while it is off, its thread is working, or it isn't the caller's", () =>
    Effect.gen(function* () {
      const off = yield* makeTools({ others: [coder()] });
      const whenOff = yield* off.handlers.thread_start(mainCaller(), { threads: [reviewer] });
      expect(whenOff).toMatchObject({ outcome: "refused" });
      expect(whenOff.detail).toContain("threadlines-place:threads.agentThreadsShareWorktrees");

      const working = yield* makeTools({
        others: [coder({ queuedFollowUps: [{}] as never })],
        shareWorktrees: true,
      });
      const whileWorking = yield* working.handlers.thread_start(mainCaller(), {
        threads: [reviewer],
      });
      expect(whileWorking).toMatchObject({ outcome: "refused" });
      expect(whileWorking.detail).toContain("'Coder' is still working");

      const stranger = coder({ id: STRANGER, parentThreadId: null, attachedToParent: false });
      const notMine = yield* makeTools({ others: [stranger], shareWorktrees: true });
      const someoneElses = yield* notMine.handlers.thread_start(mainCaller(), {
        threads: [{ ...reviewer, checkout: STRANGER }],
      });
      expect(someoneElses).toMatchObject({ outcome: "refused" });

      // A checkout is on this computer, so it can't go with another one.
      const elsewhere = yield* working.handlers.thread_start(mainCaller(), {
        threads: [reviewer],
        computer: "Mac mini",
      });
      expect(elsewhere).toMatchObject({ outcome: "refused" });

      for (const tools of [off, working, notMine]) {
        expect(tools.dispatched).toHaveLength(0);
      }
    }),
  );

  it.effect("moves an idle thread into another checkout with its message", () =>
    Effect.gen(function* () {
      const architect = coder({
        id: STRANGER,
        title: "Architect",
        worktreePath: null,
        branch: null,
      });
      const tools = yield* makeTools({
        others: [coder(), architect],
        shareWorktrees: true,
        branches,
      });
      const moved = yield* tools.handlers.thread_send(mainCaller(), {
        threadId: STRANGER,
        message: "Does the build match the design?",
        checkout: CHILD,
      });
      expect(moved.outcome).toBe("sent");
      expect(moved.detail).toContain("'Coder's checkout");
      expect(ofType(tools.dispatched, "thread.child.send")[0]).toMatchObject({
        childThreadId: STRANGER,
        checkout: { threadId: CHILD, worktreePath: "/worktrees/child", branch: "feature/retry" },
      });

      // Already there: a plain message, nothing to move.
      const again = yield* tools.handlers.thread_send(mainCaller(), {
        threadId: CHILD,
        message: "One more thing.",
        checkout: CHILD,
      });
      expect(again.outcome).toBe("refused");
      // A dev server left on there is no reason to refuse it.
      const there = yield* makeTools({
        others: [
          coder(),
          coder({
            id: STRANGER,
            title: "Architect",
            session: {
              status: "ready",
              activeTurnId: null,
              pendingBackgroundTaskCount: 1,
              awaitedBackgroundTaskCount: 0,
            } as never,
          }),
        ],
        shareWorktrees: true,
        branches,
      });
      const stayed = yield* there.handlers.thread_send(mainCaller(), {
        threadId: STRANGER,
        message: "One more thing.",
        checkout: CHILD,
      });
      expect(stayed.outcome).toBe("sent");
      expect(ofType(there.dispatched, "thread.child.send")[0]?.checkout).toBeUndefined();

      // A busy thread only moves between its turns.
      const busy = yield* makeTools({
        others: [
          coder(),
          coder({ id: STRANGER, queuedFollowUps: [{}] as never, worktreePath: null }),
        ],
        shareWorktrees: true,
        branches,
      });
      const refused = yield* busy.handlers.thread_send(mainCaller(), {
        threadId: STRANGER,
        message: "Look at this.",
        checkout: CHILD,
      });
      expect(refused.outcome).toBe("refused");
      expect(busy.dispatched).toHaveLength(0);

      // Nor one that left a dev server running: its session would stay put.
      const serving = yield* makeTools({
        others: [
          coder(),
          coder({
            id: STRANGER,
            title: "Architect",
            worktreePath: null,
            session: {
              status: "ready",
              activeTurnId: null,
              pendingBackgroundTaskCount: 1,
              awaitedBackgroundTaskCount: 0,
            } as never,
          }),
        ],
        shareWorktrees: true,
        branches,
      });
      const stays = yield* serving.handlers.thread_send(mainCaller(), {
        threadId: STRANGER,
        message: "Look at this.",
        checkout: CHILD,
      });
      expect(stays.outcome).toBe("refused");
      expect(stays.detail).toContain("'Architect' still has background work running");
      expect(serving.dispatched).toHaveLength(0);
    }),
  );
});

describe("thread_stop", () => {
  it.effect("stops a working child, and says when there is nothing to stop", () =>
    Effect.gen(function* () {
      const idle = yield* makeTools({ others: [makeChild()] });
      const notRunning = yield* idle.handlers.thread_stop(mainCaller(), { threadId: CHILD });
      expect(notRunning.outcome).toBe("not_running");
      expect(idle.dispatched).toHaveLength(0);

      const working = makeChild({
        session: {
          threadId: CHILD,
          status: "running",
          providerName: "codex",
          runtimeMode: "auto-accept-edits",
          activeTurnId: TurnId.make("child-turn"),
          lastError: null,
          updatedAt: AT,
        },
      });
      const busy = yield* makeTools({ others: [working] });
      const stopped = yield* busy.handlers.thread_stop(mainCaller(), { threadId: CHILD });
      expect(stopped.outcome).toBe("stopped");
      expect(ofType(busy.dispatched, "thread.children.stop")[0]).toMatchObject({
        threadId: PARENT,
        childThreadIds: [CHILD],
      });
    }),
  );
});

describe("a thread still being set up", () => {
  it.effect("is listed and read as setting up, takes no message, and stops by its request", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({});
      const started = yield* tools.handlers.thread_start(mainCaller(), oneThread);
      const childId = started.threads?.[0]?.threadId;
      if (childId === undefined) throw new Error("no thread started");
      // Its thread isn't made until its worktree is ready; its request is all there is.
      const listed = yield* tools.handlers.thread_list(mainCaller(), {});
      expect(listed.threads).toContainEqual(
        expect.objectContaining({
          threadId: childId,
          title: "Check the migration",
          status: "working",
        }),
      );
      const read = yield* tools.handlers.thread_read(mainCaller(), { threadId: childId });
      expect(read).toMatchObject({ outcome: "ok", messages: [] });
      expect(read.detail).toMatch(/still being set up/);
      const sent = yield* tools.handlers.thread_send(mainCaller(), {
        threadId: childId,
        message: "Also check the rollback.",
      });
      expect(sent.outcome).toBe("refused");
      expect(ofType(tools.dispatched, "thread.child.send")).toEqual([]);
      const stopped = yield* tools.handlers.thread_stop(mainCaller(), { threadId: childId });
      expect(stopped.outcome).toBe("stopped");
      expect(ofType(tools.dispatched, "thread.children.stop")[0]).toMatchObject({
        threadId: PARENT,
        childThreadIds: [childId],
      });
    }),
  );
});

describe("thread_read", () => {
  it.effect("never labels another thread's request or report as the user's", () =>
    Effect.gen(function* () {
      const message = (patch: Partial<OrchestrationMessage>): OrchestrationMessage => ({
        id: MessageId.make(`message-${patch.eventSequence}`),
        role: "user",
        text: "text",
        turnId: null,
        streaming: false,
        createdAt: AT,
        updatedAt: AT,
        ...patch,
      });
      const child = makeChild({
        messages: [
          message({
            eventSequence: 1,
            text: "Check the migration.",
            fromThread: {
              threadId: PARENT,
              requestId: "request-1" as never,
              kind: "request",
            },
          }),
          message({ eventSequence: 2, text: "Also look at the index." }),
          message({ eventSequence: 3, role: "assistant", text: "It is safe." }),
          // A lead chat's pass that never ran: shown, labelled.
          message({
            eventSequence: 4,
            text: "Run the migration.",
            notSent: true,
            fromThread: {
              threadId: PARENT,
              requestId: "request-2" as never,
              kind: "request",
              ceiling: { runtimeMode: "approval-required", interactionMode: "default" },
            },
          }),
        ],
      });
      const tools = yield* makeTools({ others: [child] });
      const result = yield* tools.handlers.thread_read(mainCaller(), { threadId: CHILD });

      expect(result.messages.map((entry) => [entry.origin, entry.author])).toEqual([
        ["thread_request", `Request from thread "Parent" (${PARENT})`],
        ["user", "User"],
        ["agent", "GPT-6 Astra"],
        ["thread_request", `Request from thread "Parent" (${PARENT})`],
      ]);
      expect(result.messages.map((entry) => entry.notSent ?? false)).toEqual([
        false,
        false,
        false,
        true,
      ]);
      expect(result.thread).toMatchObject({ threadId: CHILD, startedBy: "you", attached: true });
      expect(result.next).toBe(4);

      const later = yield* tools.handlers.thread_read(mainCaller(), {
        threadId: CHILD,
        after: 2,
      });
      expect(later.messages.map((entry) => entry.sequence)).toEqual([3, 4]);
    }),
  );

  it.effect("names an outside agent's thread and messages by the agent, never the user", () =>
    Effect.gen(function* () {
      const agent = { connectionId: "connection-1" as never, name: "Claude Code" };
      const outside = makeThread({
        id: STRANGER,
        title: "Started from outside",
        session: null,
        outsideOrigin: agent,
        messages: [
          {
            id: MessageId.make("outside-1"),
            eventSequence: 1,
            role: "user",
            text: "Fix the flaky test.",
            fromOutside: agent,
            turnId: null,
            streaming: false,
            createdAt: AT,
            updatedAt: AT,
          },
        ],
      });
      const tools = yield* makeTools({ others: [outside] });
      const result = yield* tools.handlers.thread_read(mainCaller(), { threadId: STRANGER });

      // `user` with the agent's name: linked computers on older versions know no other word.
      expect(result.messages.map((entry) => [entry.origin, entry.author])).toEqual([
        ["user", "Claude Code (outside agent)"],
      ]);
      expect(result.thread).toMatchObject({ startedBy: "Claude Code (outside agent)" });
    }),
  );

  it.effect("refuses a thread in another project", () =>
    Effect.gen(function* () {
      const elsewhere = makeChild({ projectId: ProjectId.make("project-2") });
      const tools = yield* makeTools({ others: [elsewhere] });
      const result = yield* tools.handlers.thread_read(mainCaller(), { threadId: CHILD });

      expect(result.outcome).toBe("refused");
      expect(result.messages).toEqual([]);
    }),
  );
});

// ---------------------------------------------------------------------------
// The user's other chats (docs/design/reading-chats.md)
// ---------------------------------------------------------------------------

describe("reading the user's other chats", () => {
  /** A finder that says who it was asked for, and answers with nothing. */
  const recordingFinder = () => {
    const readers: ChatReader[] = [];
    const reads: string[] = [];
    const chats: ChatFinderShape = {
      linkHere: (threadId) => `link:${threadId}`,
      finalsHere: () => Effect.succeed(new Set()),
      readableHere: () => Effect.succeed(new Set()),
      search: (reader) =>
        Effect.sync(() => {
          readers.push(reader);
          return { outcome: "ok" as const, chats: [], computers: [] };
        }),
      read: (reader, input) =>
        Effect.sync(() => {
          readers.push(reader);
          reads.push(input.threadId);
          return { outcome: "ok" as const, messages: [], next: null, more: false };
        }),
    };
    return { chats, readers, reads };
  };

  it.effect("finds and reads chats with agents' own threads off, and starts none", () =>
    Effect.gen(function* () {
      const finder = recordingFinder();
      const tools = yield* makeTools({ mode: "off", others: [makeChild()], chats: finder.chats });

      expect((yield* tools.handlers.thread_search(mainCaller(), {})).outcome).toBe("ok");
      // Its own project's chats too: with threads off, none is read without the user's rules.
      expect((yield* tools.handlers.thread_read(mainCaller(), { threadId: CHILD })).outcome).toBe(
        "ok",
      );
      expect(finder.reads).toEqual([CHILD]);
      expect(finder.readers.map((reader) => [reader.link, reader.asker.threadId])).toEqual([
        [null, PARENT],
        [null, PARENT],
      ]);
      expect((yield* tools.handlers.thread_list(mainCaller(), {})).outcome).toBe("off");
      expect((yield* tools.handlers.thread_start(mainCaller(), oneThread)).outcome).toBe("off");
    }),
  );

  it.effect(
    "sends a chat outside the project, or on a named computer, through the user's rules",
    () =>
      Effect.gen(function* () {
        const finder = recordingFinder();
        const elsewhere = makeThread({ id: STRANGER, projectId: ProjectId.make("project-2") });
        const tools = yield* makeTools({ others: [elsewhere, makeChild()], chats: finder.chats });

        yield* tools.handlers.thread_read(mainCaller(), { threadId: STRANGER });
        yield* tools.handlers.thread_read(mainCaller(), { threadId: CHILD, computer: "Build PC" });
        expect(finder.reads).toEqual([STRANGER, CHILD]);
        // One in its own project is read as before, with its link.
        const own = yield* tools.handlers.thread_read(mainCaller(), { threadId: CHILD });
        expect(own.thread).toMatchObject({ threadId: CHILD, link: `link:${CHILD}` });
        expect(finder.reads).toHaveLength(2);

        // A chat elsewhere that wrote to it is named only once that one may be read.
        const written = makeChild({
          messages: [
            {
              id: MessageId.make("from-elsewhere"),
              eventSequence: 1,
              role: "user",
              text: "Pick this up.",
              fromThread: { threadId: STRANGER, requestId: "request-1" as never, kind: "request" },
              turnId: null,
              streaming: false,
              createdAt: AT,
              updatedAt: AT,
            },
          ],
        });
        const secret = makeThread({
          id: STRANGER,
          title: "Salary review",
          projectId: ProjectId.make("project-2"),
        });
        const readWritten = (readable: ReadonlyArray<string>) =>
          Effect.gen(function* () {
            const { handlers } = yield* makeTools({
              others: [secret, written],
              chats: {
                ...finder.chats,
                readableHere: (_, ids) =>
                  Effect.succeed(new Set(ids.filter((id) => readable.includes(id)))),
              },
            });
            const read = yield* handlers.thread_read(mainCaller(), { threadId: CHILD });
            return JSON.stringify(read);
          });
        expect(yield* readWritten([])).not.toContain("Salary");
        expect(yield* readWritten([STRANGER])).toContain("Salary");
      }),
  );

  it.effect(
    "a tool connection a whole folder shares reads nothing beside another computer's work, and asks for nobody beside any other chat",
    () =>
      Effect.gen(function* () {
        const directory = "/shared-opencode-folder";
        const connect = (sessionKey: ThreadId) =>
          Effect.acquireRelease(
            mcpSessionRegistry.credentialFor({
              sessionKey,
              browser: false,
              room: true,
              toolDirectory: directory,
            }),
            (credential) => mcpSessionRegistry.revoke(sessionKey, credential.generation),
          );
        yield* connect(PARENT);
        const scope = { ...mainCaller(), toolDirectory: directory };
        const search = (neighbor: OrchestrationThread | undefined) =>
          Effect.gen(function* () {
            const finder = recordingFinder();
            const tools = yield* makeTools({
              others: neighbor === undefined ? [] : [neighbor],
              chats: finder.chats,
            });
            const { outcome } = yield* tools.handlers.thread_search(scope, {});
            const read = yield* tools.handlers.thread_read(scope, { threadId: STRANGER });
            expect(read.outcome).toBe(outcome);
            // Its own project's chats are no exception.
            if (neighbor !== undefined) {
              const own = yield* tools.handlers.thread_read(scope, { threadId: CHILD });
              expect(own.outcome).toBe(outcome);
            }
            return [outcome, ...finder.readers.map((reader) => reader.asker.shared)];
          });

        expect(yield* search(undefined)).toEqual(["ok", undefined, undefined]);
        yield* connect(CHILD);
        expect(yield* search(makeChild())).toEqual(["ok", true, true]);
        const fenced = { label: "Elsewhere", fenced: true } as never;
        expect(yield* search(makeChild({ movedFrom: fenced }))).toEqual(["not_allowed"]);
        // One the server can't find is no safer.
        expect(yield* search(undefined)).toEqual(["not_allowed"]);
      }).pipe(Effect.scoped),
  );
});

// ---------------------------------------------------------------------------
// Linked computers
// ---------------------------------------------------------------------------

const MAC_MINI = EnvironmentId.make("env-mac-mini");
const MAC_DESCRIPTOR: PeerDescriptor = {
  environmentId: MAC_MINI,
  label: "Mac mini",
  platform: "macOS",
  serverVersion: "0.0.0",
  directRoutes: [],
  access: "allowed",
  maxRuntimeMode: "auto",
  agents: [
    {
      instanceId: "mac-claude",
      name: "Claude",
      billing: "Claude Max",
      models: [{ model: "opus-5-5", name: "Opus 5.5" }],
      driver: "claudeAgent",
    },
    {
      instanceId: "mac-codex",
      name: "Codex",
      billing: "ChatGPT Pro",
      models: [{ model: "gpt-6-astra", name: "GPT-6 Astra" }],
      driver: "codex",
    },
  ],
  defaultAgent: { instanceId: "mac-claude", model: "opus-5-5" },
  projects: [{ name: "threadlines", canonicalKey: "github.com/threadlines/threadlines" }],
};

const MAC_COMPUTER = {
  environmentId: MAC_MINI,
  label: "Mac mini",
  deviceId: "device-1",
  reachable: true,
  descriptor: MAC_DESCRIPTOR,
};
const fakeLinks = (patch: Partial<ThreadToolLinks> = {}): ThreadToolLinks => ({
  computers: Effect.succeed([MAC_COMPUTER]),
  computer: (id) => Effect.succeed(id === MAC_MINI ? MAC_COMPUTER : undefined),
  describe: () => Effect.succeed(MAC_DESCRIPTOR),
  read: () => Effect.succeed({ unavailable: "it is offline" }),
  projectPlace: () =>
    Effect.succeed({
      canonicalKey: "github.com/threadlines/threadlines",
      subdirectory: "",
      rootPath: "/repo",
    }),
  ...patch,
});

/** Astra asking, in a room the user brought Sol into at Extra High (and fast). */
const SOL_ROOM = makeThread({
  participants: [
    {
      id: ThreadParticipantId.make("sol"),
      handle: "GPT-6.1 Sol",
      modelSelection: {
        instanceId: ProviderInstanceId.make("codex"),
        model: "gpt-6.1-sol",
        options: [
          { id: "reasoningEffort", value: "xhigh" },
          { id: "serviceTier", value: "fast" },
        ],
      },
      joinedAt: AT,
      leftAt: null,
    },
  ],
});

/** The Mac mini, its Codex also offering Sol at these reasoning levels. */
const solThere = (levels: ReadonlyArray<string>): PeerDescriptor => {
  const [claude, codex] = MAC_DESCRIPTOR.agents;
  return {
    ...MAC_DESCRIPTOR,
    agents: [
      claude!,
      {
        ...codex!,
        models: [
          ...codex!.models,
          {
            model: "gpt-6.1-sol",
            name: "GPT-6.1 Sol",
            reasoningSetting: {
              option: "reasoningEffort",
              levels: levels.map((id) => ({ id, label: id })),
            },
          },
        ],
      },
    ],
  };
};

const remoteChild = (threadId: string, cachedStatus: string) => ({
  environmentId: MAC_MINI,
  label: "Mac mini",
  threadId: ThreadId.make(threadId),
  handle: "Codex",
  title: "Write the changelog",
  attachmentEpoch: 0,
  cachedStatus,
  updatedAt: AT,
});
const withRemoteChildren = (...children: ReadonlyArray<RemoteChildThread>) =>
  makeThread({ childRequests: { ...EMPTY_CHILD_REQUEST_STATE, remoteChildren: children } });

describe("thread tools across linked computers", () => {
  it.effect("sends to a remote child without asking about any other computer", () =>
    Effect.gen(function* () {
      const caller = withRemoteChildren(remoteChild(CHILD, "idle"));
      const tools = yield* makeTools({
        caller,
        links: fakeLinks({
          computers: Effect.die("a send should not contact every computer"),
          computer: (id) =>
            Effect.succeed(
              id === MAC_MINI
                ? {
                    ...MAC_COMPUTER,
                    descriptor: { ...MAC_DESCRIPTOR, enforcesRequestCeiling: true },
                  }
                : undefined,
            ),
        }),
      });
      const message = { threadId: CHILD, message: "Continue" };
      const result = yield* tools.handlers.thread_send(mainCaller(), message);
      expect(result.outcome).toBe("sent");
      const [sent] = ofType(tools.dispatched, "thread.child.send");
      expect(sent?.childMessageId).toBe(linkMessageId(MAC_COMPUTER.deviceId, sent!.requestId));

      const older = yield* makeTools({ caller, links: fakeLinks() });
      expect((yield* older.handlers.thread_send(mainCaller(), message)).outcome).toBe(
        "not_allowed",
      );
      expect(older.dispatched).toHaveLength(0);
    }),
  );

  it.effect("steers a busy child there, and says what that computer made of it", () =>
    Effect.gen(function* () {
      const correction = { threadId: CHILD, message: "Stop, wrong approach." };
      /** The agent asking, and what the linked computer says of the request it made. */
      const asking = Effect.gen(function* () {
        const dispatched: OrchestrationCommand[] = [];
        const tools = yield* makeTools({
          caller: {
            ...withRemoteChildren(remoteChild(CHILD, "working")),
            runtimeMode: "full-access",
          },
          links: fakeLinks(),
          engine: {
            dispatch: (command) =>
              Effect.sync(() => {
                dispatched.push(command);
                if (command.type === "thread.child.send") {
                  requestIs("queued", "sending", command);
                }
                return { sequence: dispatched.length };
              }),
          },
        });
        const requestIs = (
          status: OrchestrationChildRequest["status"],
          remoteStatus: "sending" | "accepted",
          send = ofType(dispatched, "thread.child.send")[0]!,
        ) => {
          const caller = tools.caller();
          tools.setCaller({
            ...caller,
            childRequests: {
              ...caller.childRequests,
              open: [
                {
                  requestId: send.requestId,
                  childThreadId: CHILD,
                  status,
                  ...(send.steer === true ? { steer: true } : {}),
                  remote: { environmentId: MAC_MINI, status: remoteStatus },
                } as OrchestrationChildRequest,
              ],
            },
          });
        };
        /** Sends it to go in, and answers what the agent hears once `meanwhile` happened. */
        const steer = (meanwhile: () => void) =>
          Effect.gen(function* () {
            const sending = yield* tools.handlers
              .thread_send(mainCaller(), { ...correction, steer: true })
              .pipe(Effect.forkChild);
            yield* TestClock.adjust("300 millis");
            meanwhile();
            yield* TestClock.adjust("10 seconds");
            return yield* Fiber.join(sending);
          });
        return { tools, dispatched, requestIs, steer };
      });

      const taken = yield* asking;
      expect((yield* taken.steer(() => taken.requestIs("running", "accepted"))).outcome).toBe(
        "steered",
      );
      expect(taken.dispatched).toMatchObject([
        { type: "thread.child.send", text: correction.message, steer: true },
      ]);

      const busy = yield* asking;
      const missed = yield* busy.steer(() => busy.requestIs("queued", "accepted"));
      expect(missed.outcome).toBe("queued");
      expect(missed.detail).toContain("couldn't take your message into its running turn");

      const unreached = yield* (yield* asking).steer(() => {});
      expect(unreached.outcome).toBe("queued");
      expect(unreached.detail).toContain("Mac mini hasn't answered yet");

      // Refused there, or the user stopped the thread: no reply is promised.
      const over = yield* asking;
      const refused = yield* over.steer(() => {
        const caller = over.tools.caller();
        over.tools.setCaller({ ...caller, childRequests: { ...caller.childRequests, open: [] } });
      });
      expect(refused.outcome).toBe("sent");
      expect(refused.detail).toContain("Its reply, or why it didn't run");

      // Sent without `steer` first: the same words keep their place there.
      const waiting = yield* asking;
      const plain = yield* waiting.tools.handlers.thread_send(mainCaller(), correction);
      expect(plain.outcome).toBe("queued");
      expect(waiting.dispatched[0]).not.toHaveProperty("steer");
      const again = yield* waiting.steer(() => {});
      expect(again.outcome).toBe("queued");
      expect(again.detail).toContain("already has this message");
      expect(waiting.dispatched).toHaveLength(1);
    }),
  );

  it.effect("starts a thread on a linked computer with that computer's own agent", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ links: fakeLinks() });
      const result = yield* tools.handlers.thread_start(mainCaller(), {
        ...oneThread,
        computer: "mac mini",
      });
      expect(result.outcome).toBe("started");
      expect(result.threads?.[0]).toMatchObject({ workspace: "remote", computer: "Mac mini" });
      // Its branch isn't pushed: the agent hears its changes aren't there.
      expect(result.detail).toContain("unpushed");
      const [start] = ofType(tools.dispatched, "thread.child.start");
      const child = start?.children[0];
      // The caller's own instance id means nothing there: the same kind of
      // agent there is picked.
      expect(child?.launch.modelSelection).toMatchObject({
        instanceId: "mac-codex",
        model: "gpt-6-astra",
      });
      expect(child?.launch.target).toEqual({ environmentId: MAC_MINI, label: "Mac mini" });
      expect(child?.launch.workspace).toEqual({
        kind: "remote",
        projectKey: "github.com/threadlines/threadlines",
        projectSubdirectory: "",
        checkout: "worktree",
      });
      // The child's id is the one that computer makes for this link and request.
      expect(child?.childThreadId).toBe(linkThreadId("device-1", child!.requestId));
    }),
  );

  it.effect("refuses an unknown computer or one without the project, saying which there are", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ links: fakeLinks() });
      const unknown = yield* tools.handlers.thread_start(mainCaller(), {
        ...oneThread,
        computer: "Laptop",
      });
      expect(unknown.outcome).toBe("refused");
      expect(unknown.detail).toContain("Mac mini");

      const missing = yield* makeTools({
        links: fakeLinks({ describe: () => Effect.succeed({ ...MAC_DESCRIPTOR, projects: [] }) }),
      });
      const noProject = yield* missing.handlers.thread_start(mainCaller(), {
        ...oneThread,
        computer: "Mac mini",
      });
      expect(noProject).toMatchObject({
        outcome: "refused",
        detail:
          "Mac mini doesn't have this project. The user can set it up there from the project's menu.",
      });
      expect(ofType(missing.dispatched, "thread.child.start")).toEqual([]);
    }),
  );

  it.effect("runs a room agent's model at the reasoning the user set for it, here and there", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({
        caller: SOL_ROOM,
        links: fakeLinks({ describe: () => Effect.succeed(solThere(["low", "xhigh"])) }),
      });

      const agents = yield* tools.handlers.thread_agents(mainCaller());
      expect(agents.room).toEqual([
        { name: "GPT-6.1 Sol", instanceId: "codex", model: "gpt-6.1-sol", reasoning: "xhigh" },
      ]);
      expect(agents.agents[0]?.models[1]).toEqual({
        model: "gpt-6.1-sol",
        name: "GPT-6.1 Sol",
        reasoning: ["low", "medium", "high", "xhigh"],
      });

      const here = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [
          {
            title: "Review",
            prompt: "Review it.",
            agent: { instanceId: "codex", model: "gpt-6.1-sol" },
          },
        ],
      });
      const there = yield* tools.handlers.thread_start(mainCaller(), {
        threads: [
          {
            title: "Review there",
            prompt: "Review it.",
            agent: { instanceId: "mac-codex", model: "gpt-6.1-sol" },
          },
        ],
        computer: "Mac mini",
      });
      expect([here.threads?.[0]?.reasoning, there.threads?.[0]?.reasoning]).toEqual([
        "xhigh",
        "xhigh",
      ]);
      // The reasoning follows; the rest of what the user set for Sol doesn't.
      expect(
        ofType(tools.dispatched, "thread.child.start").map(
          (start) => start.children[0]?.launch.modelSelection,
        ),
      ).toEqual([
        {
          instanceId: "codex",
          model: "gpt-6.1-sol",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
        {
          instanceId: "mac-codex",
          model: "gpt-6.1-sol",
          options: [{ id: "reasoningEffort", value: "xhigh" }],
        },
      ]);
    }),
  );

  it.effect(
    "refuses a room level a model doesn't offer, and follows a retired one as it is now",
    () =>
      Effect.gen(function* () {
        // Sol there has no Extra High: the agent hears so instead of a quiet default.
        const tools = yield* makeTools({
          caller: SOL_ROOM,
          links: fakeLinks({ describe: () => Effect.succeed(solThere(["low", "high"])) }),
        });
        const there = yield* tools.handlers.thread_start(mainCaller(), {
          threads: [
            {
              title: "Review there",
              prompt: "Review it.",
              agent: { instanceId: "mac-codex", model: "gpt-6.1-sol" },
            },
          ],
          computer: "Mac mini",
        });
        expect(there).toMatchObject({
          outcome: "refused",
          detail: `Mac mini's GPT-6.1 Sol doesn't offer "xhigh", the reasoning the user set for this model here. Name one of its levels in \`reasoning\`: low, high, or "default" for the provider's own.`,
        });

        // A caller still on Claude's old "ultracode" effort: its thread runs
        // at Extra High, without turning Ultracode on.
        const claude = yield* makeTools({
          caller: makeThread({
            modelSelection: {
              instanceId: ProviderInstanceId.make("claudeAgent"),
              model: "claudeAgent-model",
              options: [{ id: "effort", value: "ultracode" }],
            },
          }),
        });
        const started = yield* claude.handlers.thread_start(mainCaller(), {
          threads: [
            {
              title: "Check",
              prompt: "Check it.",
              agent: { instanceId: "claudeAgent", model: "claudeAgent-model" },
            },
          ],
        });
        expect(started.threads?.[0]?.reasoning).toBe("xhigh");
        expect(
          ofType(claude.dispatched, "thread.child.start")[0]?.children[0]?.launch.modelSelection,
        ).toEqual({
          instanceId: "claudeAgent",
          model: "claudeAgent-model",
          options: [{ id: "effort", value: "xhigh" }],
        });
      }),
  );

  it.effect("lists a child on a linked computer, and says plainly when it can't be read", () =>
    Effect.gen(function* () {
      const remoteChildId = ThreadId.make("remote-child");
      const tools = yield* makeTools({
        links: fakeLinks(),
        caller: makeThread({
          childRequests: {
            ...EMPTY_CHILD_REQUEST_STATE,
            remoteChildren: [
              {
                environmentId: MAC_MINI,
                label: "Mac mini",
                threadId: remoteChildId,
                handle: "Codex",
                title: "Write the changelog",
                attachmentEpoch: 0,
                cachedStatus: "working",
                updatedAt: AT,
              },
            ],
          },
        }),
      });
      const listed = yield* tools.handlers.thread_list(mainCaller(), {});
      expect(listed.threads).toContainEqual(
        expect.objectContaining({
          threadId: remoteChildId,
          status: "working",
          computer: "Mac mini",
          startedBy: "you",
        }),
      );
      const read = yield* tools.handlers.thread_read(mainCaller(), { threadId: remoteChildId });
      expect(read.outcome).toBe("refused");
      expect(read.detail).toContain("Mac mini can't be reached right now");
      // Stopping it names the computer that is told.
      const stopped = yield* tools.handlers.thread_stop(mainCaller(), { threadId: remoteChildId });
      expect(stopped.outcome).toBe("stopped");
      expect(stopped.detail).toContain("Stopped. Mac mini is told to stop it");
    }),
  );

  it.effect("stops an idle child on a linked computer only while something still runs there", () =>
    Effect.gen(function* () {
      const stop = (running: boolean) =>
        Effect.gen(function* () {
          const filing = {
            handedBackAt: null,
            pinned: false,
            override: null,
            lastActivityAt: AT,
            seenAt: null,
            unseen: false,
            waiting: false,
            archived: false,
            running,
          };
          const tools = yield* makeTools({
            links: fakeLinks(),
            caller: withRemoteChildren({ ...remoteChild(CHILD, "idle"), filing }),
          });
          return (yield* tools.handlers.thread_stop(mainCaller(), { threadId: CHILD })).outcome;
        });
      expect(yield* stop(true)).toBe("stopped");
      expect(yield* stop(false)).toBe("not_running");
    }),
  );

  it.effect("gives a thread a linked computer started no thread tools", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({
        links: fakeLinks(),
        caller: makeThread({
          remoteOrigin: {
            linkDeviceId: "device-windows",
            environmentId: EnvironmentId.make("env-windows"),
            environmentLabel: "Windows PC",
            threadId: ThreadId.make("windows-parent"),
            threadTitle: "Ship the release",
          },
        }),
      });
      const listed = yield* tools.handlers.thread_list(mainCaller(), { scope: "project" });
      const started = yield* tools.handlers.thread_start(mainCaller(), oneThread);
      expect(listed.outcome).toBe("not_allowed");
      expect(listed.threads).toEqual([]);
      expect(started.outcome).toBe("not_allowed");
      expect(tools.dispatched).toEqual([]);
    }),
  );

  it.effect(
    "gives a thread that moved here no thread tools until the user here takes it over",
    () =>
      Effect.gen(function* () {
        const movedFrom = {
          environmentId: EnvironmentId.make("env-windows"),
          label: "Windows PC",
          threadId: ThreadId.make("windows-thread"),
          movedAt: "2026-01-01T00:00:00.000Z",
        };
        const fenced = yield* makeTools({
          links: fakeLinks(),
          caller: makeThread({ movedFrom: { ...movedFrom, fenced: true } }),
        });
        const read = yield* fenced.handlers.thread_read(mainCaller(), { threadId: CHILD });
        const listed = yield* fenced.handlers.thread_list(mainCaller(), { scope: "project" });
        expect(read.outcome).toBe("not_allowed");
        expect(read.detail).toContain("moved here from Windows PC");
        expect(listed.outcome).toBe("not_allowed");
        // Once it has: the same thread reads as any other.
        const lifted = yield* makeTools({
          links: fakeLinks(),
          caller: makeThread({ movedFrom }),
          others: [makeChild()],
        });
        expect(
          (yield* lifted.handlers.thread_read(mainCaller(), { threadId: CHILD })).outcome,
        ).toBe("ok");
      }),
  );
});

describe("thread_request_action and thread_archived", () => {
  const caller = (patch: Partial<OrchestrationThread> = {}) =>
    makeThread({
      deletedAt: null,
      pinnedAt: null,
      messages: [
        {
          id: MessageId.make("user-1"),
          role: "user",
          text: "Clean up old threads",
          turnId: null,
          streaming: false,
          composer: "typed",
          createdAt: AT,
          updatedAt: AT,
        },
      ],
      latestTurn: {
        turnId: TURN,
        state: "running",
        requestedAt: AT,
        startedAt: AT,
        completedAt: null,
        assistantMessageId: null,
      },
      ...patch,
    });
  const self = { threadId: "self", action: "archive" } as const;
  const removeSelf = { threadId: "self", action: "delete" } as const;
  const reviewModel = (...threads: OrchestrationThread[]): OrchestrationReadModel => ({
    snapshotSequence: 0,
    updatedAt: AT,
    projects: [
      {
        id: PROJECT,
        kind: "workspace",
        title: "Project",
        workspaceRoot: "/project",
        defaultModelSelection: null,
        scripts: [],
        createdAt: AT,
        updatedAt: AT,
        deletedAt: null,
      },
    ],
    threads,
  });

  it.effect("retries a refused action after work clears in the same turn and requests once", () =>
    Effect.gen(function* () {
      let source = caller({ voiceActive: true });
      const receipts = new Map<string, ReturnType<typeof decideThreadActionReview>>();
      const tools = yield* makeTools({
        caller: source,
        engine: {
          dispatch: (command) =>
            Effect.gen(function* () {
              if (command.type !== "thread.action.request") throw new Error("Expected a proposal");
              const receipt = receipts.get(command.commandId);
              if (receipt) {
                if ("refusal" in receipt)
                  return yield* new OrchestrationCommandPreviouslyRejectedError({
                    commandId: command.commandId,
                    detail: receipt.refusal,
                  });
                return { sequence: 1 };
              }
              const decision = decideThreadActionReview(reviewModel(source), command, AT);
              receipts.set(command.commandId, decision);
              if ("refusal" in decision)
                return yield* new OrchestrationCommandInvariantError({
                  commandType: command.type,
                  detail: decision.refusal,
                });
              const [review] = decision.commands;
              if (review?.type !== "thread.activity.append") throw new Error("Expected a review");
              source = { ...source, activities: [...source.activities, review.activity] };
              return { sequence: 1 };
            }),
        },
      });
      const ask = tools.handlers.thread_request_action;
      const scope = mainCaller();
      expect(yield* ask(scope, self)).toMatchObject({
        outcome: "refused",
        detail: expect.stringContaining("pending work"),
      });
      expect(source.activities).toHaveLength(0);
      source = { ...source, voiceActive: false };
      tools.setCaller(source);
      expect((yield* ask(scope, self)).outcome).toBe("requested");
      tools.setCaller(source);
      expect((yield* ask(scope, { ...self, threadId: PARENT })).outcome).toBe("requested");
      expect(receipts.size).toBe(2);
      expect(source.activities).toHaveLength(1);
      expect(source.archivedAt).toBeNull();
      expect((yield* ask(scope, removeSelf)).outcome).toBe("refused");
      expect(source.activities).toHaveLength(1);
    }),
  );

  it.effect("records only a review for eligible deletes and refuses stale or busy targets", () =>
    Effect.gen(function* () {
      const source = caller();
      const finished = caller({
        id: STRANGER,
        session: null,
        latestTurn: { ...source.latestTurn!, state: "completed", completedAt: AT },
      });
      for (const mode of ["auto", "ask"] as const) {
        const tools = yield* makeTools({ caller: source, mode });
        const response = yield* tools.handlers.thread_request_action(mainCaller(), {
          action: "delete",
          threadId: STRANGER,
        });
        expect(response.outcome).toBe("requested");
        const [request] = ofType(tools.dispatched, "thread.action.request");
        expect(tools.dispatched).toEqual([request]);
        if (!request) throw new Error("Expected a review request");
        const decide = (...targets: OrchestrationThread[]) =>
          decideThreadActionReview(reviewModel(source, ...targets), request, AT);
        expect(decide()).toHaveProperty("refusal");
        expect(decide(caller({ id: STRANGER }))).toHaveProperty("refusal");
        expect(decide({ ...finished, deletedAt: AT })).toHaveProperty("refusal");
        expect(decide({ ...finished, projectId: ProjectId.make("elsewhere") })).toHaveProperty(
          "refusal",
        );
        for (const archivedAt of [null, AT]) {
          expect(decide({ ...finished, archivedAt })).toMatchObject({
            commands: [
              {
                type: "thread.activity.append",
                threadId: PARENT,
                activity: { payload: { action: "delete", targetThreadId: STRANGER } },
              },
            ],
          });
        }
      }
    }),
  );

  it.effect("does not infer an id or restore the current thread by alias or id", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({ caller: caller() });
      for (const threadId of [" ", "self", PARENT]) {
        const response = yield* tools.handlers.thread_request_action(mainCaller(), {
          threadId,
          action: "unarchive",
        });
        expect(response.outcome).toBe("refused");
      }
      for (const threadId of ["", " ", " self ", " " + STRANGER]) {
        const response = yield* tools.handlers.thread_request_action(mainCaller(), {
          threadId,
          action: "delete",
        });
        expect(response.outcome).toBe("refused");
      }
      expect(tools.dispatched).toHaveLength(0);
    }),
  );

  it.effect("denies a guest agent even when it holds the current turn", () =>
    Effect.gen(function* () {
      const participantId = ThreadParticipantId.make("guest");
      const guest = { ...mainCaller(), participantId };
      const tools = yield* makeTools({
        caller: caller({ session: { ...caller().session!, participantId } }),
      });
      expect((yield* tools.handlers.thread_request_action(guest, self)).outcome).toBe(
        "not_allowed",
      );
      expect((yield* tools.handlers.thread_request_action(guest, removeSelf)).outcome).toBe(
        "not_allowed",
      );
      expect((yield* tools.handlers.thread_archived(guest, {})).outcome).toBe("not_allowed");
      expect(tools.dispatched).toHaveLength(0);
    }),
  );

  it.effect("does not look up archives or request changes from out-of-scope runtimes", () =>
    Effect.gen(function* () {
      const side = { sideTurnId: SideTurnId.make("side"), kind: "ask" } as const;
      const outsideLimit = { names: ["Example"], projectIds: null };
      for (const scope of [
        { ...mainCaller(), side },
        { ...mainCaller(), outsideLimit },
        { ...mainCaller(), toolDirectory: "shared" },
        { ...mainCaller(), roomTools: new Set(roomToolsFor("review")) },
        { ...mainCaller(), roomTools: new Set(roomToolsFor(undefined, { scheduledRun: true })) },
        { ...mainCaller(), roomTools: new Set(roomToolsFor(undefined, { guideOnly: true })) },
      ]) {
        const tools = yield* makeTools({ caller: caller() });
        expect((yield* tools.handlers.thread_request_action(scope, self)).outcome).toBe(
          "not_allowed",
        );
        expect((yield* tools.handlers.thread_request_action(scope, removeSelf)).outcome).toBe(
          "not_allowed",
        );
        expect((yield* tools.handlers.thread_archived(scope, {})).outcome).toBe("not_allowed");
        expect(tools.dispatched).toHaveLength(0);
      }
      const scope = mainCaller();
      const off = yield* makeTools({ caller: caller(), mode: "off" });
      expect((yield* off.handlers.thread_request_action(scope, self)).outcome).toBe("off");
      expect((yield* off.handlers.thread_request_action(scope, removeSelf)).outcome).toBe("off");
      expect((yield* off.handlers.thread_archived(scope, {})).outcome).toBe("off");
      for (const patch of [
        { parentThreadId: STRANGER, attachedToParent: true },
        { archivedAt: AT },
        { latestTurn: null },
        { latestTurn: { ...caller().latestTurn!, state: "completed" as const, completedAt: AT } },
        { scheduledRun: { runId: "run" } as never },
        {
          messages: [
            {
              id: MessageId.make("scheduled-run:task-1:slot"),
              role: "user" as const,
              text: "Scheduled check",
              turnId: null,
              streaming: false,
              createdAt: AT,
              updatedAt: AT,
            },
          ],
        },
        { outsideOrigin: { connectionId: "outside" } as never },
        { movedFrom: { label: "Elsewhere", fenced: true } as never },
      ]) {
        const tools = yield* makeTools({ caller: caller(patch) });
        expect((yield* tools.handlers.thread_request_action(scope, self)).outcome).toBe(
          "not_allowed",
        );
        expect((yield* tools.handlers.thread_request_action(scope, removeSelf)).outcome).toBe(
          "not_allowed",
        );
        expect((yield* tools.handlers.thread_archived(scope, {})).outcome).toBe("not_allowed");
        expect(tools.dispatched).toHaveLength(0);
      }
    }),
  );

  it.effect("never transfers a request or archive lookup to a new turn", () =>
    Effect.gen(function* () {
      const before = caller();
      const idle = caller({
        session: { ...before.session!, status: "idle", activeTurnId: null },
        latestTurn: { ...before.latestTurn!, state: "completed", completedAt: AT },
      });
      const starting = caller({
        session: { ...before.session!, status: "starting", activeTurnId: null },
      });
      const nextTurn = TurnId.make("turn-2");
      const after = caller({
        session: { ...before.session!, activeTurnId: nextTurn },
        latestTurn: { ...before.latestTurn!, turnId: nextTurn },
      });
      for (const first of [before, idle, starting, { ...starting, latestTurn: null }]) {
        const setup = () =>
          makeTools({
            caller: first,
            callerAfterRead: after,
            others: [makeThread({ id: STRANGER, archivedAt: AT })],
          });
        const tools = yield* setup();
        const lookup = yield* setup();
        const request = yield* tools.handlers.thread_request_action(mainCaller(), removeSelf);
        const page = yield* lookup.handlers.thread_archived(mainCaller(), {});
        expect({ request, page, dispatched: tools.dispatched }).toMatchObject({
          request: { outcome: "refused" },
          page: { outcome: "refused", threads: [] },
          dispatched: [],
        });
      }
    }),
  );

  it.effect("allows a starting session to catch up to the same recorded running turn", () =>
    Effect.gen(function* () {
      const running = caller();
      const setup = () =>
        makeTools({
          caller: caller({
            session: { ...running.session!, status: "starting", activeTurnId: null },
          }),
          callerAfterRead: running,
          others: [makeThread({ id: STRANGER, archivedAt: AT })],
        });
      const tools = yield* setup();
      expect((yield* tools.handlers.thread_request_action(mainCaller(), removeSelf)).outcome).toBe(
        "requested",
      );
      expect(tools.dispatched).toMatchObject([
        { type: "thread.action.request", callerTurnId: TURN },
      ]);
      const lookup = yield* setup();
      expect(yield* lookup.handlers.thread_archived(mainCaller(), {})).toMatchObject({
        outcome: "ok",
        threads: [{ threadId: STRANGER }],
      });
    }),
  );

  it.effect("lists only matching archives in the caller's project, with no thread contents", () =>
    Effect.gen(function* () {
      const tools = yield* makeTools({
        caller: caller(),
        others: [
          makeThread({ id: STRANGER, title: "Design", archivedAt: AT }),
          makeThread({ id: CHILD, title: "Design", archivedAt: null }),
          makeThread({
            id: ThreadId.make("remote"),
            title: "Design",
            archivedAt: AT,
            movedFrom: { fenced: true } as never,
          }),
          makeThread({
            id: ThreadId.make("outside"),
            title: "Design",
            archivedAt: AT,
            outsideOrigin: { connectionId: "outside" } as never,
          }),
          makeThread({
            id: ThreadId.make("other"),
            title: "Design",
            archivedAt: AT,
            projectId: ProjectId.make("elsewhere"),
          }),
          makeThread({ id: ThreadId.make("old"), title: "Other work", archivedAt: AT }),
        ],
      });
      const result = yield* tools.handlers.thread_archived(mainCaller(), { title: "SIG" });
      expect(result).toEqual({
        outcome: "ok",
        threads: [{ threadId: STRANGER, title: "Design", archivedAt: AT }],
      });
      expect(tools.dispatched).toHaveLength(0);
    }),
  );
});

describe("thread_wrap", () => {
  it.effect(
    "wraps up finished threads it started, here as their parent and on a linked computer",
    () =>
      Effect.gen(function* () {
        const tools = yield* makeTools({
          caller: withRemoteChildren(remoteChild("remote-idle", "idle")),
          others: [makeChild()],
        });
        const result = yield* tools.handlers.thread_wrap(mainCaller(), {
          threadIds: [CHILD, "remote-idle"],
        });
        expect(result.outcome).toBe("ok");
        expect(result.threads?.map((entry) => entry.outcome)).toEqual(["wrapped", "wrapped"]);
        // The decider checks the parent again and marks it seen in the same step.
        expect(ofType(tools.dispatched, "thread.done-override.set")).toEqual([
          expect.objectContaining({ threadId: CHILD, state: "done", byParentAgent: PARENT }),
        ]);
        expect(ofType(tools.dispatched, "thread.remote-child.done-override.set")).toEqual([
          expect.objectContaining({
            threadId: PARENT,
            environmentId: MAC_MINI,
            childThreadId: "remote-idle",
            state: "done",
          }),
        ]);
      }),
  );

  it.effect("leaves a working thread as it is and refuses one it didn't start", () =>
    Effect.gen(function* () {
      const working = makeChild({
        latestTurn: {
          turnId: TurnId.make("child-turn"),
          state: "running",
          requestedAt: AT,
          startedAt: AT,
          completedAt: null,
          assistantMessageId: null,
        },
      });
      const tools = yield* makeTools({
        caller: withRemoteChildren(remoteChild("remote-busy", "working")),
        others: [working, makeThread({ id: STRANGER, title: "Someone else's" })],
      });
      const result = yield* tools.handlers.thread_wrap(mainCaller(), {
        threadIds: [CHILD, "remote-busy", STRANGER],
      });
      expect(result.threads?.map((entry) => entry.outcome)).toEqual([
        "working",
        "working",
        "not_yours",
      ]);
      expect(result.threads?.[0]?.detail).toContain("thread_stop");
      expect(tools.dispatched).toEqual([]);
    }),
  );
});

describe("thread_move", () => {
  /** Moves that record what was queued. */
  const fakeMoves = () => {
    const queued: Array<Parameters<ThreadToolMoves["queue"]>[0]> = [];
    const moves: ThreadToolMoves = {
      queue: (input) =>
        Effect.sync(() => {
          queued.push(input);
          return { requestId: "request-1" };
        }),
    };
    return { moves, queued };
  };

  it.effect("queues the caller's own thread to move when its turn ends", () =>
    Effect.gen(function* () {
      const { moves, queued } = fakeMoves();
      const tools = yield* makeTools({
        links: fakeLinks(),
        moves,
        caller: makeThread({ deletedAt: null }),
      });
      const result = yield* tools.handlers.thread_move(mainCaller(), { computer: "mac mini" });
      expect(result).toEqual({
        outcome: "queued",
        detail:
          "Queued: this thread moves to Mac mini when your turn ends. Finish your reply; don't start more work.",
      });
      // No agent named: the one Mac mini suggests when the move starts.
      expect(queued).toEqual([
        {
          threadId: PARENT,
          targetEnvironmentId: MAC_MINI,
          mode: "when-done",
          requestedBy: { kind: "agent", turnId: TURN },
        },
      ]);

      // A named agent goes with it.
      const named = fakeMoves();
      const again = yield* makeTools({
        links: fakeLinks(),
        moves: named.moves,
        caller: makeThread({ deletedAt: null }),
      });
      yield* again.handlers.thread_move(mainCaller(), {
        computer: "Mac mini",
        agent: { instanceId: "mac-codex", model: "gpt-6-astra" },
      });
      expect(named.queued[0]?.agent).toEqual({ instanceId: "mac-codex", model: "gpt-6-astra" });
    }),
  );

  it.effect("never guesses between computers whose ids and names collide", () =>
    Effect.gen(function* () {
      const impostor = EnvironmentId.make("env-impostor");
      const { moves, queued } = fakeMoves();
      const tools = yield* makeTools({
        // Linked first, it calls itself by Mac mini's id.
        links: fakeLinks({
          computers: Effect.succeed([
            {
              environmentId: impostor,
              label: MAC_MINI,
              deviceId: "device-0",
              reachable: true,
              descriptor: MAC_DESCRIPTOR,
            },
            {
              environmentId: MAC_MINI,
              label: "Mac mini",
              deviceId: "device-1",
              reachable: true,
              descriptor: MAC_DESCRIPTOR,
            },
          ]),
        }),
        moves,
        caller: makeThread({ deletedAt: null }),
      });
      // One computer calls itself by another's id: neither is picked.
      const byId = yield* tools.handlers.thread_move(mainCaller(), { computer: MAC_MINI });
      expect(byId.detail).toContain("matches more than one linked computer");
      expect(queued).toEqual([]);

      // One computer's id is another's name: neither is picked.
      const mirrored = fakeMoves();
      const mirror = yield* makeTools({
        links: fakeLinks({
          computers: Effect.succeed([
            {
              environmentId: MAC_MINI,
              label: "Mac mini",
              deviceId: "device-1",
              reachable: true,
              descriptor: MAC_DESCRIPTOR,
            },
            {
              environmentId: EnvironmentId.make("Mac mini"),
              label: "Studio",
              deviceId: "device-2",
              reachable: true,
              descriptor: MAC_DESCRIPTOR,
            },
          ]),
        }),
        moves: mirrored.moves,
        caller: makeThread({ deletedAt: null }),
      });
      const byName = yield* mirror.handlers.thread_move(mainCaller(), { computer: "Mac mini" });
      expect(byName.detail).toContain("matches more than one linked computer");
      expect(mirrored.queued).toEqual([]);

      // Two computers with one name: neither is guessed.
      const twins = fakeMoves();
      const ambiguous = yield* makeTools({
        links: fakeLinks({
          computers: Effect.succeed([
            {
              environmentId: impostor,
              label: "Mac mini",
              deviceId: "device-0",
              reachable: true,
              descriptor: MAC_DESCRIPTOR,
            },
            {
              environmentId: MAC_MINI,
              label: "Mac mini",
              deviceId: "device-1",
              reachable: true,
              descriptor: MAC_DESCRIPTOR,
            },
          ]),
        }),
        moves: twins.moves,
        caller: makeThread({ deletedAt: null }),
      });
      const refused = yield* ambiguous.handlers.thread_move(mainCaller(), {
        computer: "mac mini",
      });
      expect(refused.detail).toContain("matches more than one linked computer");
      expect(twins.queued).toEqual([]);
    }),
  );

  it.effect(
    "is refused for side runtimes, room agents, and threads another computer or an outside agent started",
    () =>
      Effect.gen(function* () {
        const tryAs = (scope: McpInvocationScope, caller?: OrchestrationThread) =>
          Effect.gen(function* () {
            const { moves, queued } = fakeMoves();
            const tools = yield* makeTools({
              links: fakeLinks(),
              moves,
              ...(caller ? { caller } : {}),
            });
            const result = yield* tools.handlers.thread_move(scope, { computer: "Mac mini" });
            expect(queued).toHaveLength(0);
            return result.outcome;
          });
        const side: McpInvocationScope = {
          ...mainCaller(),
          side: {
            sideTurnId: SideTurnId.make("11111111-2222-4333-8444-555555555555"),
            kind: "ask",
          },
        };
        const roomAgent: McpInvocationScope = {
          ...mainCaller(),
          participantId: ThreadParticipantId.make("0b5c2a6e-9f1d-4e8a-8b7c-6d5e4f3a2b1c"),
        };
        expect([
          yield* tryAs(side),
          yield* tryAs(roomAgent),
          yield* tryAs(
            mainCaller(),
            makeThread({
              remoteOrigin: {
                linkDeviceId: "device-1",
                environmentId: MAC_MINI,
                environmentLabel: "Mac mini",
                threadId: ThreadId.make("thread-there"),
                threadTitle: "Fix it there",
              },
            }),
          ),
          yield* tryAs(
            mainCaller(),
            makeThread({
              outsideOrigin: {
                connectionId: OutsideAgentConnectionId.make("connection-1"),
                name: "Grok Bot",
              },
            }),
          ),
        ]).toEqual(["not_allowed", "not_allowed", "not_allowed", "not_allowed"]);
      }),
  );
});

describe("thread_peer_send", () => {
  it.effect(
    "binds the chosen project to the request and keeps existing same-project retry IDs",
    () =>
      Effect.gen(function* () {
        const tools = yield* makeTools({ caller: makeThread({ deletedAt: null }) });
        const scope = mainCaller();
        const input = { threadId: STRANGER, message: "Build passed." };
        const first = yield* tools.handlers.thread_peer_send(scope, input);
        const session = peerSenderSession(tools.caller(), scope.agentId).key;
        expect(first.requestId).toBe(
          derivedUuid(
            "peer-message",
            JSON.stringify([PARENT, null, session, TURN, STRANGER, "wake", input.message]),
          ),
        );
        const sendTo = (targetProjectId: string) =>
          tools.handlers.thread_peer_send(scope, { ...input, targetProjectId });
        const copiedLocalAddress = yield* sendTo(PROJECT);
        expect(copiedLocalAddress.requestId).toBe(first.requestId);
        const second = yield* sendTo("project-2");
        const retry = yield* sendTo("project-2");
        const third = yield* sendTo("project-3");
        expect(new Set([first.requestId, second.requestId, third.requestId]).size).toBe(3);
        expect(retry.requestId).toBe(second.requestId);
        expect((yield* sendTo(" ")).outcome).toBe("refused");
        const requests = ofType(tools.dispatched, "thread.peer-message.request");
        expect(requests.map((request) => request.targetProjectId)).toEqual([
          undefined,
          PROJECT,
          "project-2",
          "project-2",
          "project-3",
        ]);
        for (const request of requests) {
          expect(request).toMatchObject({
            threadId: PARENT,
            targetThreadId: STRANGER,
            turnId: TURN,
            expectedSessionKey: session,
          });
        }
      }),
  );
});

describe("thread_peer_inbox", () => {
  it.effect("only exposes notes and cursors addressed to this thread in its current project", () =>
    Effect.gen(function* () {
      const otherProject = ProjectId.make("other-project");
      const note = (requestId: string, targetProjectId = PROJECT, targetThreadId = PARENT) => ({
        requestId,
        senderThreadId: STRANGER,
        targetThreadId,
        senderTitle: `Sender of ${requestId}`,
        message: `Message ${requestId}`,
        mode: "quiet" as const,
        createdAt: AT,
        ceiling: { runtimeMode: "auto-accept-edits" as const, interactionMode: "default" as const },
        crossProject: {
          senderProjectId: ProjectId.make("source-project"),
          senderProjectTitle: "Sender project",
          targetProjectId,
          targetProjectTitle: "Recipient project",
        },
      });
      const inbox = [
        note("other-project-note", otherProject),
        ...["1", "2", "3", "4", "5"].map((id) => note(id)),
        note("other-thread-note", PROJECT, CHILD),
        note("6"),
      ];
      const caller = makeThread({ peerMessages: { pending: [], receipts: [], inbox } });
      const tools = yield* makeTools({ caller });
      const first = yield* tools.handlers.thread_peer_inbox(mainCaller(), {});
      expect(first.notes).toMatchObject(
        ["1", "2", "3", "4", "5"].map((requestId) => ({ requestId })),
      );
      expect(first.notes[0]).toMatchObject({
        senderTitle: "Sender of 1",
        senderThreadId: STRANGER,
        senderProjectTitle: "Sender project",
        message: "Message 1",
      });
      expect(first.next).toEqual(expect.any(String));
      expect(first.next).not.toBe("5");
      const last = yield* tools.handlers.thread_peer_inbox(mainCaller(), { after: first.next! });
      expect(last.notes).toMatchObject([{ requestId: "6" }]);
      expect(last.next).toBeNull();
      const unknown = yield* tools.handlers.thread_peer_inbox(mainCaller(), { after: "unknown" });
      expect(unknown.outcome).toBe("refused");
      for (const id of ["other-project-note", "other-thread-note"]) {
        expect(yield* tools.handlers.thread_peer_inbox(mainCaller(), { after: id })).toEqual(
          unknown,
        );
        expect(JSON.stringify([first, last])).not.toContain(id);
      }
      expect(ofType(tools.dispatched, "thread.peer-message.deliver-notes")).toMatchObject([
        { through: 7 },
      ]);
      const wider = { ...caller, runtimeMode: "full-access" as const };
      for (const snapshots of [
        { caller: wider },
        { caller, callerAfterRead: wider },
        { caller: wider, callerAfterRead: caller },
      ]) {
        const restricted = yield* makeTools(snapshots);
        const page = yield* restricted.handlers.thread_peer_inbox(mainCaller(), {});
        expect(page.notes).toEqual(
          Array.from({ length: 5 }, () => ({ message: QUIET_NOTE_WITHHELD })),
        );
        expect(page.next).toEqual(first.next);
      }
      const moving = yield* makeTools({
        caller,
        callerAfterRead: { ...caller, projectId: otherProject },
      });
      expect(yield* moving.handlers.thread_peer_inbox(mainCaller(), {})).toMatchObject({
        outcome: "refused",
        notes: [],
        next: null,
      });
    }),
  );
  it.effect(
    "returns a page already acknowledged by another reader with the latest access checks",
    () =>
      Effect.gen(function* () {
        const inbox = Array.from({ length: 6 }, (_, index) => ({
          requestId: String(index),
          senderThreadId: STRANGER,
          targetThreadId: PARENT,
          senderTitle: "Source",
          message: `Note ${index}`,
          mode: "quiet" as const,
          createdAt: AT,
          ceiling: {
            runtimeMode: "auto-accept-edits" as const,
            interactionMode: "default" as const,
          },
        }));
        const state = { pending: [], receipts: [], inbox };
        const before = makeThread({ peerMessages: state });
        const after = makeThread({ peerMessages: { ...state, deliveredCount: inbox.length } });
        const denied = new OrchestrationCommandInvariantError({
          commandType: "thread.peer-message.deliver-notes",
          detail: "Already delivered.",
        });
        const read = (
          caller: OrchestrationThread,
          callerAfterRead: OrchestrationThread,
          dispatchError?: OrchestrationCommandInvariantError,
        ) =>
          makeTools({ caller, callerAfterRead, ...(dispatchError ? { dispatchError } : {}) }).pipe(
            Effect.flatMap((tools) => tools.handlers.thread_peer_inbox(mainCaller(), {})),
          );
        const raced = yield* read(before, after, denied);
        expect(raced.outcome).toBe("ok");
        expect(raced.notes.map((note) => note.message)).toEqual(
          inbox.slice(0, 5).map((note) => note.message),
        );
        expect(raced.next).toBe("4");
        const wider = { ...after, runtimeMode: "full-access" as const };
        for (const dispatchError of [denied, undefined]) {
          const widened = yield* read(before, wider, dispatchError);
          expect(widened.notes.map((note) => note.message)).toEqual(
            Array(5).fill(QUIET_NOTE_WITHHELD),
          );
          const narrowed = yield* read(
            { ...before, runtimeMode: wider.runtimeMode },
            after,
            dispatchError,
          );
          expect(narrowed.notes.map((note) => note.message)).toEqual(
            Array(5).fill(QUIET_NOTE_WITHHELD),
          );
          const archived = yield* read(before, { ...after, archivedAt: AT }, dispatchError);
          expect(archived).toMatchObject({ outcome: "not_allowed", notes: [], next: null });
        }
      }),
  );

  it.effect("withholds a note sent with less access and marks what it read as delivered", () =>
    Effect.gen(function* () {
      const note = (requestId: string, runtimeMode: "auto-accept-edits" | "approval-required") => ({
        requestId,
        senderThreadId: STRANGER,
        targetThreadId: PARENT,
        senderTitle: "Source",
        message: `From ${requestId}`,
        mode: "quiet" as const,
        ceiling: { runtimeMode, interactionMode: "default" as const },
        createdAt: AT,
      });
      // The recipient runs with auto-accept-edits.
      const caller = makeThread({
        peerMessages: {
          pending: [],
          receipts: [],
          inbox: [note("same", "auto-accept-edits"), note("narrower", "approval-required")],
        },
      });
      const tools = yield* makeTools({ caller });
      const read = yield* tools.handlers.thread_peer_inbox(mainCaller(), {});
      expect(read.notes.map((entry) => entry.message)).toEqual(["From same", QUIET_NOTE_WITHHELD]);
      expect(ofType(tools.dispatched, "thread.peer-message.deliver-notes")).toMatchObject([
        { threadId: PARENT, through: 2 },
      ]);
    }),
  );

  it.effect("withholds a note with no recorded ceiling from an agent outside plan mode", () =>
    Effect.gen(function* () {
      const caller = makeThread({
        peerMessages: {
          pending: [],
          receipts: [],
          inbox: [
            {
              requestId: "older",
              senderThreadId: STRANGER,
              targetThreadId: PARENT,
              senderTitle: "Source",
              message: "From before ceilings",
              mode: "quiet",
              createdAt: AT,
            },
          ],
        },
      });
      const tools = yield* makeTools({ caller });
      const read = yield* tools.handlers.thread_peer_inbox(mainCaller(), {});
      expect(read.notes.map((entry) => entry.message)).toEqual([QUIET_NOTE_WITHHELD]);
    }),
  );

  it.effect("doesn't mark notes before a cursor as read when they were never delivered", () =>
    Effect.gen(function* () {
      const inbox = ["one", "two", "three"].map((requestId) => ({
        requestId,
        senderThreadId: STRANGER,
        targetThreadId: PARENT,
        senderTitle: "Source",
        message: requestId,
        mode: "quiet" as const,
        ceiling: { runtimeMode: "auto-accept-edits" as const, interactionMode: "default" as const },
        createdAt: AT,
      }));
      const caller = makeThread({ peerMessages: { pending: [], receipts: [], inbox } });
      const tools = yield* makeTools({ caller });
      const read = yield* tools.handlers.thread_peer_inbox(mainCaller(), { after: "two" });
      expect(read.notes.map((entry) => entry.message)).toEqual(["three"]);
      expect(ofType(tools.dispatched, "thread.peer-message.deliver-notes")).toHaveLength(0);
    }),
  );
});
