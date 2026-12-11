import {
  ChildRequestBatchId,
  ChildRequestId,
  CheckpointRef,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  LEAD_PASS_NOT_RUN_ACTIVITY_KIND,
  MessageId,
  PEER_MESSAGE_CHAR_LIMIT,
  PEER_WAKE_MESSAGE_CHAR_LIMIT,
  type OrchestrationSession,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  EnvironmentId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
  OutsideAgentConnectionId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSession,
  ThreadParticipantId,
  ThreadId,
  ThreadMoveId,
  ThreadMoveRequestId,
  TurnId,
} from "@threadlines/contracts";
import { childStartRefusal, withinModeCeiling } from "@threadlines/shared/childThreads";
import { LEAD_MOVE_REFUSAL } from "@threadlines/shared/projectLead";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vite-plus/test";

import { isProjectLeadThread } from "./commandInvariants.ts";
import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";
import {
  peerFeedbackForTurn,
  peerMessageStanding,
  peerSenderSession,
  quietPeerMessageAddressMatches,
} from "./peerMessageDecisions.ts";
import { threadMoveRefusals } from "./threadMoveDecisions.ts";

const now = "2026-11-16T10:00:00.000Z";
const projectId = ProjectId.make("project-1");
const LEAD = ThreadId.make("lead");
const OTHER = ThreadId.make("other");
const CHILD = ThreadId.make("child");
const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-5-5" };

function thread(id: ThreadId, overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id,
    projectId,
    title: id,
    modelSelection: model,
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    effectiveCwd: null,
    goal: null,
    latestTurn: null,
    createdAt: now,
    updatedAt: now,
    archivedAt: null,
    pinnedAt: null,
    pullRequestAutoFix: false,
    pullRequestAutoMerge: null,
    linkedPullRequests: [],
    agentRequests: EMPTY_AGENT_REQUEST_STATE,
    parentThreadId: null,
    parentTurnId: null,
    attachedToParent: false,
    parentAttachmentEpoch: 0,
    handedBackAt: null,
    handedBackTurnId: null,
    archivedWithParentAt: null,
    childRequests: EMPTY_CHILD_REQUEST_STATE,
    participants: [],
    doneOverride: null,
    lastSeenAt: null,
    deletedAt: null,
    messages: [],
    proposedPlans: [],
    activities: [],
    checkpoints: [],
    diffStatBaselineTurnCount: 0,
    session: null,
    ...overrides,
  };
}

function readModel(threads: ReadonlyArray<OrchestrationThread>): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: now,
    projects: [
      {
        id: projectId,
        kind: "workspace",
        title: "threadlines",
        workspaceRoot: "/repo",
        defaultModelSelection: null,
        scripts: [],
        createdAt: now,
        updatedAt: now,
        deletedAt: null,
      },
    ],
    threads,
  };
}

type Planned = Omit<OrchestrationEvent, "sequence">;

async function run(current: OrchestrationReadModel, command: OrchestrationCommand) {
  const decided = await Effect.runPromise(
    decideOrchestrationCommand({ command, readModel: current }),
  );
  const events = (Array.isArray(decided) ? decided : [decided]) as ReadonlyArray<Planned>;
  let next = current;
  let sequence = current.snapshotSequence;
  for (const event of events) {
    sequence += 1;
    next = await Effect.runPromise(
      projectEvent(next, { ...event, sequence } as OrchestrationEvent),
    );
  }
  return { events, model: next };
}

const refusal = async (current: OrchestrationReadModel, command: OrchestrationCommand) => {
  const exit = await Effect.runPromiseExit(
    decideOrchestrationCommand({ command, readModel: current }),
  );
  return Exit.isFailure(exit) ? JSON.stringify(exit.cause) : null;
};

const setLead = (threadId: ThreadId | null): OrchestrationCommand => ({
  type: "project.lead.set",
  commandId: CommandId.make(`lead-${threadId ?? "none"}`),
  projectId,
  threadId,
});

const leadOf = (current: OrchestrationReadModel) =>
  current.projects.find((project) => project.id === projectId)?.leadThreadId ?? null;

describe("project lead chat", () => {
  it("names a lead, replaces it in one event, and stops having one", async () => {
    const start = readModel([thread(LEAD), thread(OTHER)]);
    const first = await run(start, setLead(LEAD));
    expect(leadOf(first.model)).toBe(LEAD);
    expect(isProjectLeadThread(first.model, thread(LEAD))).toBe(true);

    const replaced = await run(first.model, setLead(OTHER));
    expect(replaced.events).toHaveLength(1);
    expect(leadOf(replaced.model)).toBe(OTHER);
    expect(isProjectLeadThread(replaced.model, thread(LEAD))).toBe(false);

    const cleared = await run(replaced.model, setLead(null));
    expect(leadOf(cleared.model)).toBeNull();
  });

  it("refuses a thread another thread owns, an archived one, and General Chats", async () => {
    const owned = thread(CHILD, { parentThreadId: LEAD, attachedToParent: true });
    const archived = thread(OTHER, { archivedAt: now });
    const start = readModel([thread(LEAD), owned, archived]);
    expect(await refusal(start, setLead(CHILD))).toContain("belongs to the thread that started");
    expect(await refusal(start, setLead(OTHER))).toContain("Archived threads");

    const generalChats = {
      ...start,
      projects: start.projects.map((project) => ({ ...project, kind: "general-chat" as const })),
    };
    expect(await refusal(generalChats, setLead(LEAD))).not.toBeNull();
  });

  it("ends the lead when its thread is archived or deleted", async () => {
    const start = (await run(readModel([thread(LEAD)]), setLead(LEAD))).model;
    const archived = await run(start, {
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: LEAD,
    });
    expect(leadOf(archived.model)).toBeNull();
    // Coming back from the archive does not make it the lead again.
    const unarchived = await run(archived.model, {
      type: "thread.unarchive",
      commandId: CommandId.make("unarchive"),
      threadId: LEAD,
    });
    expect(leadOf(unarchived.model)).toBeNull();

    const deleted = await run(start, {
      type: "thread.delete",
      commandId: CommandId.make("delete"),
      threadId: LEAD,
    });
    expect(leadOf(deleted.model)).toBeNull();
  });

  it("reads a pointer at an archived or missing thread as no lead", () => {
    const ghost = readModel([thread(LEAD, { archivedAt: now })]);
    const pointing = {
      ...ghost,
      projects: ghost.projects.map((project) => ({ ...project, leadThreadId: LEAD })),
    };
    expect(isProjectLeadThread(pointing, thread(LEAD))).toBe(false);
    const missing = { ...pointing, threads: [] };
    expect(isProjectLeadThread(missing, thread(LEAD))).toBe(false);
  });

  it("keeps the lead top-level and on this computer", async () => {
    const separated = thread(LEAD, { parentThreadId: OTHER, attachedToParent: false });
    const start = (await run(readModel([thread(OTHER), separated]), setLead(LEAD))).model;
    expect(
      await refusal(start, {
        type: "thread.parent-attachment.set",
        commandId: CommandId.make("attach"),
        threadId: LEAD,
        attached: true,
        createdAt: now,
      }),
    ).toContain("lead chat");

    const lead = start.threads.find((entry) => entry.id === LEAD)!;
    expect(threadMoveRefusals(start, lead)).toContainEqual({
      kind: "blocked",
      code: "lead",
      words: LEAD_MOVE_REFUSAL,
    });
  });
});

const LEAD_TURN = TurnId.make("lead-turn-1");
const PRIMARY = { participantId: null };

function session(threadId: ThreadId, overrides: Partial<OrchestrationSession> = {}) {
  return {
    threadId,
    status: "running",
    providerName: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    runtimeMode: "auto-accept-edits",
    activeTurnId: LEAD_TURN,
    lastError: null,
    updatedAt: now,
    ...overrides,
  } satisfies OrchestrationSession;
}

/** A lead at work, and a thread the user started by hand. */
async function leadAndHandMade(target: Partial<OrchestrationThread> = {}) {
  return (
    await run(
      readModel([
        thread(LEAD, { session: session(LEAD), runtimeMode: "auto-accept-edits" }),
        thread(OTHER, { runtimeMode: "approval-required", ...target }),
      ]),
      setLead(LEAD),
    )
  ).model;
}

const PASS_MESSAGE = MessageId.make("pass-message-1");
const pass = (
  overrides: Partial<Extract<OrchestrationCommand, { type: "thread.lead.pass" }>> = {},
) =>
  ({
    type: "thread.lead.pass",
    commandId: CommandId.make("pass-1"),
    threadId: LEAD,
    from: PRIMARY,
    callerTurnId: LEAD_TURN,
    targetThreadId: OTHER,
    requestId: ChildRequestId.make("pass-request-1"),
    messageId: PASS_MESSAGE,
    text: "Fix the flaky checkout test.",
    createdAt: now,
    ...overrides,
  }) satisfies OrchestrationCommand;

const sendQueued = (messageId: MessageId): OrchestrationCommand => ({
  type: "thread.follow-up.send-queued",
  commandId: CommandId.make(`send-${messageId}`),
  threadId: OTHER,
  messageId,
  createdAt: now,
});

describe("lead chat passes", () => {
  it("queues a pass in a thread the lead did not start, records no request, and runs it there", async () => {
    const start = await leadAndHandMade();
    const passed = await run(start, pass());
    const lead = threadIn(passed.model, LEAD);
    const target = threadIn(passed.model, OTHER);
    expect(lead.childRequests.open).toEqual([]);
    const message = target.messages.find((entry) => entry.id === PASS_MESSAGE);
    expect(message?.fromThread).toMatchObject({
      threadId: LEAD,
      kind: "request",
      ceiling: { runtimeMode: "auto-accept-edits" },
    });

    const ran = await run(passed.model, sendQueued(PASS_MESSAGE));
    expect(ran.events.some((event) => event.type === "thread.turn-start-requested")).toBe(true);
    // Nothing is owed back: no request settles anywhere.
    expect(ran.events.some((event) => event.type.startsWith("thread.child-request"))).toBe(false);
    expect(threadIn(ran.model, OTHER).childRequests.passCeiling).toEqual({
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    });
  });

  it("holds what a passed-to thread sends its own threads to the pass's ceiling", async () => {
    const RAISED = ThreadId.make("raised-child");
    const ran = (
      await run(
        await run(
          await leadAndHandMade({
            session: session(OTHER, { status: "ready", activeTurnId: null }),
          }),
          pass(),
        ).then((r) => r.model),
        sendQueued(PASS_MESSAGE),
      )
    ).model;
    const OTHER_TURN = TurnId.make("other-turn-1");
    const own = { parentThreadId: OTHER, attachedToParent: true };
    const working = {
      ...ran,
      threads: [
        ...ran.threads.map((entry) =>
          entry.id === OTHER
            ? { ...entry, session: session(OTHER, { activeTurnId: OTHER_TURN }) }
            : entry,
        ),
        // The user raised this one above its parent, and above the lead.
        thread(RAISED, { ...own, runtimeMode: "full-access" }),
        thread(CHILD, { ...own, runtimeMode: "approval-required" }),
      ],
    };
    const send = (childThreadId: ThreadId): OrchestrationCommand => ({
      type: "thread.child.send",
      commandId: CommandId.make(`send-to-${childThreadId}`),
      threadId: OTHER,
      requestId: ChildRequestId.make(`send-to-${childThreadId}`),
      from: PRIMARY,
      callerTurnId: OTHER_TURN,
      childThreadId,
      childMessageId: MessageId.make(`message-to-${childThreadId}`),
      text: "Run it with full access.",
      createdAt: now,
    });
    expect(await refusal(working, send(RAISED))).toContain("more access than the lead chat");
    const within = await run(working, send(CHILD));
    expect(threadIn(within.model, OTHER).childRequests.open).toHaveLength(1);
  });

  it("refuses rooms, threads another thread owns, and threads the user stopped", async () => {
    const room = await leadAndHandMade({
      participants: [
        {
          id: "agent-1" as never,
          handle: "Reviewer",
          modelSelection: model,
          addedAt: now,
        } as never,
      ],
    });
    expect(await refusal(room, pass())).toContain("Rooms take work from the user");
    const owned = await leadAndHandMade({ parentThreadId: CHILD, attachedToParent: true });
    expect(await refusal(owned, pass())).toContain("Message the thread that started it");
    const stopped = await leadAndHandMade({
      latestTurn: {
        turnId: TurnId.make("t"),
        state: "interrupted",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: null,
      },
    });
    expect(await refusal(stopped, pass())).toContain("The user stopped that thread");
    // A thread that is not the lead can't pass anything.
    const notLead = (await run(await leadAndHandMade(), setLead(null))).model;
    expect(await refusal(notLead, pass())).toContain("not a thread you started");
  });

  it("takes a pass back when a user message queued ahead widened the thread's access", async () => {
    const passed = (await run(await leadAndHandMade(), pass())).model;
    // The user raised the thread's access while the pass waited.
    const widened = (
      await run(passed, {
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("widen"),
        threadId: OTHER,
        runtimeMode: "full-access",
        createdAt: now,
      })
    ).model;
    const sent = await run(widened, sendQueued(PASS_MESSAGE));
    expect(sent.events.some((event) => event.type === "thread.turn-start-requested")).toBe(false);
    const target = threadIn(sent.model, OTHER);
    expect(target.queuedFollowUps ?? []).toEqual([]);
    expect(target.activities.some((entry) => entry.kind === LEAD_PASS_NOT_RUN_ACTIVITY_KIND)).toBe(
      true,
    );
    expect(threadIn(sent.model, LEAD).childRequests.pendingNotes[0]?.text).toContain("did not run");
    expect(target.messages.find((entry) => entry.id === PASS_MESSAGE)?.notSent).toBe(true);
  });

  it("marks a pass the user took off the queue as never sent", async () => {
    const passed = (await run(await leadAndHandMade(), pass())).model;
    const unqueued = await run(passed, {
      type: "thread.follow-up.unqueue",
      commandId: CommandId.make("unqueue-pass"),
      threadId: OTHER,
      messageId: PASS_MESSAGE,
      createdAt: now,
    });
    const message = threadIn(unqueued.model, OTHER).messages.find((m) => m.id === PASS_MESSAGE);
    expect(message?.notSent).toBe(true);
  });

  it("marks a pass Stop dropped before it started, and says so to the lead", async () => {
    const ran = (
      await run(
        await run(await leadAndHandMade(), pass()).then((r) => r.model),
        sendQueued(PASS_MESSAGE),
      )
    ).model;
    const stopped = (
      await run(ran, {
        type: "thread.message.not-run",
        commandId: CommandId.make("not-run-stopped"),
        threadId: OTHER,
        messageId: PASS_MESSAGE,
        reason: "stopped",
        createdAt: now,
      })
    ).model;
    const target = threadIn(stopped, OTHER);
    expect(target.messages.find((entry) => entry.id === PASS_MESSAGE)?.notSent).toBe(true);
    expect(
      target.activities.find((entry) => entry.kind === LEAD_PASS_NOT_RUN_ACTIVITY_KIND)?.summary,
    ).toBe("Not run: this thread was stopped before it started.");
    expect(threadIn(stopped, LEAD).childRequests.pendingNotes[0]?.text).toContain(
      "the user stopped that thread",
    );
  });

  it("marks a pass refused right before it reached the agent, and never runs it again", async () => {
    const ran = (
      await run(
        await run(await leadAndHandMade(), pass()).then((r) => r.model),
        sendQueued(PASS_MESSAGE),
      )
    ).model;
    // The provider layer's last check refused it: the thread's access went up.
    const refused = await run(ran, {
      type: "thread.message.not-run",
      commandId: CommandId.make("not-run"),
      threadId: OTHER,
      messageId: PASS_MESSAGE,
      reason: "ceiling",
      createdAt: now,
    });
    const target = threadIn(refused.model, OTHER);
    expect(target.messages.find((entry) => entry.id === PASS_MESSAGE)?.notSent).toBe(true);
    expect(target.activities.some((entry) => entry.kind === LEAD_PASS_NOT_RUN_ACTIVITY_KIND)).toBe(
      true,
    );
    expect(threadIn(refused.model, LEAD).childRequests.pendingNotes[0]?.text).toContain(
      "did not run",
    );
    // Said once: a second report changes nothing.
    expect(
      (
        await run(refused.model, {
          type: "thread.message.not-run",
          commandId: CommandId.make("not-run-again"),
          threadId: OTHER,
          messageId: PASS_MESSAGE,
          reason: "stopped",
          createdAt: now,
        })
      ).events,
    ).toEqual([]);
    // Back within the ceiling, a retry still doesn't send it.
    const failed = {
      ...refused.model,
      threads: refused.model.threads.map((entry) =>
        entry.id === OTHER
          ? {
              ...entry,
              session: session(OTHER, { status: "error", activeTurnId: null, lastError: "boom" }),
            }
          : entry,
      ),
    };
    expect(
      await refusal(failed, {
        type: "thread.turn.retry",
        commandId: CommandId.make("retry-not-sent"),
        threadId: OTHER,
        createdAt: now,
      }),
    ).toContain("was never sent. Send it yourself to run it");
  });

  it("refuses to retry a pass above its ceiling: the user sends it themselves", async () => {
    const ran = (
      await run(
        await run(await leadAndHandMade(), pass()).then((r) => r.model),
        sendQueued(PASS_MESSAGE),
      )
    ).model;
    const failed = {
      ...ran,
      threads: ran.threads.map((entry) =>
        entry.id === OTHER
          ? {
              ...entry,
              runtimeMode: "full-access" as const,
              session: session(OTHER, { status: "error", activeTurnId: null, lastError: "boom" }),
            }
          : entry,
      ),
    };
    expect(
      await refusal(failed, {
        type: "thread.turn.retry",
        commandId: CommandId.make("retry"),
        threadId: OTHER,
        createdAt: now,
      }),
    ).toContain("Send it yourself to run it");
  });

  it("retries the failed turn, never a pass still waiting in the queue", async () => {
    // The pass waits behind a turn of the user's that then fails.
    const userMessage = MessageId.make("user-own");
    const busy = await leadAndHandMade({
      messages: [
        {
          id: userMessage,
          role: "user",
          text: "Mine.",
          turnId: null,
          streaming: false,
          createdAt: now,
          updatedAt: now,
        },
      ],
    });
    const passed = (await run(busy, pass())).model;
    const failed = {
      ...passed,
      threads: passed.threads.map((entry) =>
        entry.id === OTHER
          ? {
              ...entry,
              session: session(OTHER, { status: "error", activeTurnId: null, lastError: "boom" }),
            }
          : entry,
      ),
    };
    const retried = await run(failed, {
      type: "thread.turn.retry",
      commandId: CommandId.make("retry-own"),
      threadId: OTHER,
      createdAt: now,
    });
    const requested = retried.events.find((event) => event.type === "thread.turn-start-requested");
    expect((requested?.payload as { messageId?: string }).messageId).toBe(userMessage);
    expect(threadIn(retried.model, OTHER).queuedFollowUps?.map((entry) => entry.messageId)).toEqual(
      [PASS_MESSAGE],
    );
  });

  it("keeps a passed-to thread from starting threads through a continue, until the user writes", async () => {
    const ran = (
      await run(
        await run(await leadAndHandMade(), pass()).then((r) => r.model),
        sendQueued(PASS_MESSAGE),
      )
    ).model;
    const blocked = (current: OrchestrationReadModel) =>
      // Asked from inside a turn of its own, as thread_start is.
      childStartRefusal(
        { ...threadIn(current, OTHER), session: session(OTHER) },
        { from: PRIMARY, callerTurnId: LEAD_TURN, count: 1 },
      );
    const idle = {
      ...ran,
      threads: ran.threads.map((entry) =>
        entry.id === OTHER
          ? { ...entry, session: session(OTHER, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    };
    const turn = (
      id: string,
      extra: Partial<Extract<OrchestrationCommand, { type: "thread.turn.start" }>>,
    ) =>
      ({
        type: "thread.turn.start",
        commandId: CommandId.make(`turn-${id}`),
        threadId: OTHER,
        message: { messageId: MessageId.make(id), role: "user", text: id, attachments: [] },
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        runtimeMode: "approval-required",
        createdAt: now,
        ...extra,
      }) satisfies OrchestrationCommand;
    const continued = (await run(idle, turn("continue", { trigger: "usageLimitReset" }))).model;
    expect(blocked(continued)?.detail).toContain("the lead chat passed on");
    // Nor does a turn no person sent (an automatic fix, a scheduled run).
    const automatic = (
      await run(
        {
          ...continued,
          threads: continued.threads.map((entry) =>
            entry.id === OTHER
              ? { ...entry, session: session(OTHER, { status: "ready", activeTurnId: null }) }
              : entry,
          ),
        },
        turn("auto-fix", {}),
      )
    ).model;
    expect(blocked(automatic)?.detail).toContain("the lead chat passed on");
    const settled = {
      ...continued,
      threads: continued.threads.map((entry) =>
        entry.id === OTHER
          ? { ...entry, session: session(OTHER, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    };
    const wrote = (await run(settled, turn("user", { composer: "typed" }))).model;
    expect(threadIn(wrote, OTHER).childRequests.passCeiling).toBeUndefined();
  });

  it("starts only the threads the user left checked, and tells the agent which it didn't", async () => {
    const first = ChildRequestId.make("start-1");
    const second = ChildRequestId.make("start-2");
    const asked = (
      await run(readModel([thread(LEAD, { session: session(LEAD) })]), {
        type: "thread.child.start",
        commandId: CommandId.make("ask"),
        threadId: LEAD,
        batchId: ChildRequestBatchId.make("batch"),
        from: PRIMARY,
        callerTurnId: LEAD_TURN,
        mode: "ask",
        children: [first, second].map((requestId, index) => ({
          requestId,
          childThreadId: ThreadId.make(`kid-${index}`),
          childMessageId: MessageId.make(`kid-message-${index}`),
          launch: {
            title: `Task ${index + 1}`,
            prompt: "Do it.",
            modelSelection: model,
            runtimeMode: "auto-accept-edits",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            reportBack: true,
            runSetup: true,
            workspace: { kind: "worktree", projectCwd: "/repo", baseRef: "main" },
          },
        })),
        createdAt: now,
      })
    ).model;
    const answered = await run(asked, {
      type: "thread.child-request.respond",
      commandId: CommandId.make("respond"),
      threadId: LEAD,
      batchId: ChildRequestBatchId.make("batch"),
      choice: "start",
      requestIds: [first],
      createdAt: now,
    });
    const state = threadIn(answered.model, LEAD).childRequests;
    expect(state.open.map((request) => [request.requestId, request.status])).toEqual([
      [first, "starting"],
    ]);
    expect(state.pendingNotes[0]?.text).toContain("but not 'Task 2'");
  });
});

const threadIn = (current: OrchestrationReadModel, id: ThreadId) => {
  const found = current.threads.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no thread ${id}`);
  return found;
};

describe("approved messages between independent sessions", () => {
  const SOURCE = ThreadId.make("independent-sender");
  const TURN = TurnId.make("peer-turn");
  const sourceSession = session(SOURCE, { activeTurnId: TURN, providerThreadId: "native-one" });
  const initial = () => readModel([thread(SOURCE, { session: sourceSession }), thread(OTHER)]);
  function request(
    overrides: Partial<Extract<OrchestrationCommand, { type: "thread.peer-message.request" }>> = {},
  ) {
    return {
      type: "thread.peer-message.request",
      commandId: CommandId.make("peer-request"),
      threadId: SOURCE,
      targetThreadId: OTHER,
      turnId: TURN,
      participantId: null,
      runtimeAgentId: "host-runtime",
      expectedSessionKey: peerSenderSession(threadIn(initial(), SOURCE), "host-runtime").key,
      requestId: "peer-request-1",
      message: "Build passed.",
      mode: "wake",
      createdAt: now,
      ...overrides,
    } satisfies OrchestrationCommand;
  }
  function respond(decision: "allowOnce" | "allowSession" | "deny", requestId = "peer-request-1") {
    return {
      type: "thread.peer-message.respond",
      commandId: CommandId.make("peer-response"),
      threadId: SOURCE,
      requestId,
      decision,
      createdAt: now,
    } satisfies OrchestrationCommand;
  }
  function change(
    current: OrchestrationReadModel,
    id: ThreadId,
    patch: Partial<OrchestrationThread>,
  ) {
    return {
      ...current,
      threads: current.threads.map((item) => (item.id === id ? { ...item, ...patch } : item)),
    };
  }

  describe("messages to another workspace project", () => {
    const destination = ProjectId.make("destination-project");
    const third = ProjectId.make("third-project");
    const neighbor = ThreadId.make("neighbor");
    const sourceProject = initial().projects[0]!;
    const start = (): OrchestrationReadModel => {
      const local = change(initial(), OTHER, { projectId: destination });
      return {
        ...local,
        projects: [
          ...local.projects,
          { ...sourceProject, id: destination, title: "Elsewhere" },
          { ...sourceProject, id: third, title: "Elsewhere" },
        ],
        threads: [...local.threads, thread(neighbor, { projectId: destination })],
      };
    };
    const send = (overrides: Parameters<typeof request>[0] = {}) =>
      request({ targetProjectId: destination, ...overrides });
    const confirm = (decision: "allowOnce" | "allowSession") => ({
      ...respond(decision),
      confirmedTargetProjectId: destination,
    });
    const scope = {
      senderProjectId: projectId,
      senderProjectTitle: sourceProject.title,
      targetProjectId: destination,
      targetProjectTitle: "Elsewhere",
    };

    it("requires an explicit destination and gives one refusal for unavailable foreign targets", async () => {
      const current = start();
      expect(await refusal(current, request())).toContain(
        "No eligible destination in this project",
      );
      const missing = await refusal(current, send({ targetThreadId: ThreadId.make("missing") }));
      expect(missing).toContain("No eligible destination");
      for (const inaccessible of [
        change(current, OTHER, { projectId: third }),
        change(current, OTHER, { archivedAt: now }),
        change(current, OTHER, { runtimeMode: "full-access" }),
        { ...current, projects: current.projects.filter((project) => project.id !== destination) },
        {
          ...current,
          projects: current.projects.map((project) =>
            project.id === destination ? { ...project, kind: "general-chat" as const } : project,
          ),
        },
      ]) {
        expect(await refusal(inaccessible, send())).toEqual(missing);
      }
      const asked = (await run(current, send())).model;
      expect(threadIn(asked, SOURCE).peerMessages?.pending[0]?.crossProject).toEqual(scope);
      expect(await refusal(asked, request())).toContain("different message");
    });

    it("allows one wake with the displayed project confirmed, and denies even from older cards", async () => {
      const asked = (await run(start(), send())).model;
      expect(await refusal(asked, respond("allowOnce"))).toContain(
        "confirm the destination project",
      );
      expect(
        await refusal(asked, { ...respond("allowSession"), confirmedTargetProjectId: third }),
      ).toContain("confirm the destination project");
      const denied = (await run(asked, respond("deny"))).model;
      expect(threadIn(denied, SOURCE).peerMessages?.destinationGrants).toBeUndefined();
      expect(threadIn(denied, OTHER).queuedFollowUps ?? []).toEqual([]);
      const allowed = (await run(asked, confirm("allowOnce"))).model;
      const queued = threadIn(allowed, OTHER).queuedFollowUps![0]!;
      expect(queued.fromThread?.crossProject).toEqual(scope);
      const consumed = await run(allowed, sendQueued(queued.messageId));
      expect(consumed.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
        true,
      );
      const again = await run(allowed, send({ requestId: "again" }));
      expect(again.events.map((event) => event.type)).toEqual(["thread.peer-message-proposed"]);
    });

    it("binds remembered delivery to the session, source project, target project, chat and access", async () => {
      const asked = (await run(start(), send({ mode: "quiet" }))).model;
      const allowed = (await run(asked, confirm("allowSession"))).model;
      const state = threadIn(allowed, SOURCE).peerMessages!;
      expect(state.grants).toBeUndefined();
      expect(state.receipts[0]).toMatchObject({
        decision: "allowOnce",
        destinationGrantCeiling: state.receipts[0]!.proposal.ceiling,
      });
      expect(state.receipts[0]).not.toHaveProperty("approvedCeiling");
      const note = threadIn(allowed, OTHER).peerMessages!.inbox[0]!;
      expect(note.crossProject).toEqual(scope);
      expect(quietPeerMessageAddressMatches(note, threadIn(allowed, OTHER))).toBe(true);
      expect(quietPeerMessageAddressMatches(note, { id: OTHER, projectId: third })).toBe(false);
      expect(quietPeerMessageAddressMatches(note, { id: neighbor, projectId: destination })).toBe(
        false,
      );
      const again = send({ requestId: "again", mode: "quiet" });
      expect((await run(allowed, again)).events[0]?.type).toBe("thread.peer-message-received");
      const replaced = change(allowed, SOURCE, {
        session: { ...sourceSession, providerThreadId: "fresh" },
      });
      const freshKey = peerSenderSession(threadIn(replaced, SOURCE), again.runtimeAgentId).key;
      for (const [current, command] of [
        [allowed, { ...again, targetThreadId: neighbor }],
        [change(allowed, OTHER, { projectId: third }), { ...again, targetProjectId: third }],
        [change(allowed, SOURCE, { projectId: third }), again],
        [
          change(allowed, SOURCE, {
            runtimeMode: "full-access",
            session: { ...sourceSession, runtimeMode: "full-access" },
          }),
          again,
        ],
        [replaced, { ...again, expectedSessionKey: freshKey }],
      ] as const) {
        expect((await run(current, command)).events.map((event) => event.type)).toEqual([
          "thread.peer-message-proposed",
        ]);
      }
      const local = change(allowed, neighbor, { projectId });
      expect(
        (await run(local, request({ requestId: "local", targetThreadId: neighbor }))).events[0]
          ?.type,
      ).toBe("thread.peer-message-proposed");
    });

    it("excludes existing same-project session approvals from cross-project delivery", async () => {
      const local = change(start(), neighbor, { projectId });
      const asked = (await run(local, request({ targetThreadId: neighbor }))).model;
      const allowed = (await run(asked, respond("allowSession"))).model;
      expect(threadIn(allowed, SOURCE).peerMessages?.grants).toHaveLength(1);
      expect((await run(allowed, send({ requestId: "external" }))).events[0]?.type).toBe(
        "thread.peer-message-proposed",
      );
    });

    it("requires space for a new foreign approval before resolving its destination", async () => {
      const asked = await run(start(), send({ mode: "quiet" }));
      let current = (await run(asked.model, confirm("allowSession"))).model;
      const pending = (requestId: string) => send({ targetThreadId: neighbor, requestId });
      for (let i = 0; i < 5; i++) current = (await run(current, pending(`pending-${i}`))).model;
      expect((await run(current, pending("pending-0"))).events).toEqual([]);
      const full = await refusal(current, pending("next"));
      expect(full).toContain("message requests are already waiting");
      expect(
        await refusal(change(current, neighbor, { archivedAt: now }), pending("next")),
      ).toEqual(full);
      // Approvals remain bound to the sender's original access, even with the queue full.
      const wider = change(current, SOURCE, {
        runtimeMode: "full-access",
        session: { ...sourceSession, runtimeMode: "full-access" },
      });
      expect(await refusal(wider, send({ requestId: "wider" }))).toEqual(full);
      const remembered = await run(current, send({ requestId: "approved", mode: "quiet" }));
      expect(remembered.events[0]?.type).toBe("thread.peer-message-received");
      expect(threadIn(remembered.model, SOURCE).peerMessages?.pending).toHaveLength(5);
      expect(
        await refusal(change(current, OTHER, { archivedAt: now }), send({ requestId: "approved" })),
      ).toContain("No eligible destination");
      // The established local behavior still reports an ineligible local destination first.
      expect(await refusal(current, request({ requestId: "local" }))).toContain(
        "No eligible destination in this project",
      );
    });

    it("keeps a destination approval at the narrower access in effect when the user clicked", async () => {
      const current = change(start(), OTHER, { interactionMode: "plan" });
      const pending = (await run(current, send())).model;
      const narrowed = change(pending, SOURCE, { interactionMode: "plan" });
      const granted = (await run(narrowed, confirm("allowSession"))).model;
      const receipt = threadIn(granted, SOURCE).peerMessages!.receipts[0]!;
      expect(receipt.destinationGrantCeiling).toMatchObject({ interactionMode: "plan" });
      expect(receipt.proposal.ceiling).toEqual(receipt.destinationGrantCeiling);
      const wider = change(granted, SOURCE, { interactionMode: "default" });
      const again = await run(wider, send({ requestId: "after-plan" }));
      expect(again.events.map((event) => event.type)).toEqual(["thread.peer-message-proposed"]);
    });

    it.each(["thread.archive", "thread.delete", "project.delete"] as const)(
      "expires only the pending external requests affected by %s",
      async (type) => {
        const otherProject = change(start(), neighbor, { projectId: third });
        const first = await run(otherProject, send());
        const both = await run(
          first.model,
          send({ requestId: "unaffected", targetThreadId: neighbor, targetProjectId: third }),
        );
        const commandId = CommandId.make("remove");
        const removed = await run(
          both.model,
          type === "project.delete"
            ? { type, commandId, projectId: destination, force: true }
            : { type, commandId, threadId: OTHER },
        );
        const source = threadIn(removed.model, SOURCE);
        expect(source.peerMessages?.pending.map((proposal) => proposal.requestId)).toEqual([
          "unaffected",
        ]);
        expect(source.peerMessages?.receipts).toMatchObject([
          {
            proposal: { requestId: send().requestId, targetThreadId: OTHER },
            decision: "deny",
            expired: true,
          },
        ]);
        expect(await refusal(removed.model, confirm("allowOnce"))).toContain("already decided");
        const other = await run(removed.model, {
          ...respond("allowOnce", "unaffected"),
          confirmedTargetProjectId: third,
        });
        expect(threadIn(other.model, neighbor).queuedFollowUps).toHaveLength(1);
      },
    );

    it.each(["thread.turn.retry", "thread.turn.resend"] as const)(
      "preserves %s of accepted local and cross-project messages after a recoverable provider error",
      async (type) => {
        for (const external of [false, true]) {
          const asked = await run(external ? start() : initial(), external ? send() : request());
          const allowed = await run(
            asked.model,
            external ? confirm("allowOnce") : respond("allowOnce"),
          );
          const messageId = threadIn(allowed.model, OTHER).queuedFollowUps![0]!.messageId;
          const started = await run(allowed.model, sendQueued(messageId));
          const failed = change(started.model, OTHER, {
            session: session(OTHER, {
              status: "error",
              activeTurnId: null,
              lastError: "Temporary provider error",
            }),
            latestTurn: {
              turnId: TURN,
              state: "error",
              requestedAt: now,
              startedAt: now,
              completedAt: now,
              assistantMessageId: null,
            },
          });
          const command = {
            type,
            commandId: CommandId.make("try-again"),
            threadId: OTHER,
            messageId,
            createdAt: now,
          };
          const retried = await run(failed, command);
          expect(retried.events).toContainEqual(
            expect.objectContaining({
              type: "thread.turn-start-requested",
              payload: expect.objectContaining({
                messageId,
                fromThread: expect.objectContaining({ threadId: SOURCE, peer: true }),
              }),
            }),
          );
          if (external) {
            const held = change(failed, OTHER, {
              agentRequests: { ...threadIn(failed, OTHER).agentRequests, hold: true },
            });
            expect(await refusal(held, command)).toContain("cannot run again");
            const outside = change(failed, OTHER, {
              outsideOrigin: {
                connectionId: OutsideAgentConnectionId.make("external"),
                name: "External",
              },
            });
            expect(await refusal(outside, command)).toContain("cannot run again");
            expect(await refusal(change(failed, OTHER, { projectId }), command)).toContain(
              "cannot run again",
            );
            expect(
              await refusal(change(failed, OTHER, { runtimeMode: "full-access" }), command),
            ).toContain("access");
          }
        }
      },
    );

    it("rechecks project membership on approval and at queue drain, preserving scoped failure feedback", async () => {
      const asked = (await run(start(), send())).model;
      const movedSender = change(asked, SOURCE, { projectId: destination });
      const movedRecipient = change(asked, OTHER, { projectId });
      for (const current of [movedSender, movedRecipient]) {
        expect(await refusal(current, confirm("allowOnce"))).toContain("No eligible destination");
      }
      const allowed = (await run(asked, confirm("allowOnce"))).model;
      const queued = threadIn(allowed, OTHER).queuedFollowUps![0]!;
      const deleted = {
        ...allowed,
        projects: allowed.projects.map((project) =>
          project.id === destination ? { ...project, deletedAt: now } : project,
        ),
      };
      const remote = { environmentId: EnvironmentId.make("remote"), label: "Other computer" };
      const move = {
        transferId: ThreadMoveId.make("transfer"),
        agent: model,
        target: remote,
        phase: "importing" as const,
        cancelRequested: false,
        startedAt: now,
        movedAway: { threadId: ThreadId.make("transferred-sender"), movedAt: now },
      };
      for (const invalid of [
        deleted,
        change(allowed, SOURCE, { deletedAt: now }),
        change(allowed, SOURCE, { archivedAt: now, move }),
        change(allowed, SOURCE, {
          pendingMove: {
            requestId: ThreadMoveRequestId.make("request"),
            target: remote,
            requestedAt: now,
            mode: "when-done",
            stage: "waiting",
            requestedBy: { kind: "user" },
          },
        }),
        change(allowed, SOURCE, { projectId: destination }),
        change(allowed, OTHER, { projectId }),
        change(allowed, OTHER, { archivedAt: now }),
      ]) {
        const result = await run(invalid, sendQueued(queued.messageId));
        expect(result.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
          false,
        );
        const sender = threadIn(result.model, SOURCE);
        const outcomes = sender.peerMessages?.feedback?.map((note) => note.outcome) ?? [];
        expect(outcomes).toEqual(
          sender.projectId === projectId && sender.deletedAt === null ? ["cancelled"] : [],
        );
      }
      const cancelled = (
        await run(allowed, {
          type: "thread.follow-up.unqueue",
          commandId: CommandId.make("cancel"),
          threadId: OTHER,
          messageId: queued.messageId,
          createdAt: now,
        })
      ).model;
      expect(threadIn(cancelled, SOURCE).peerMessages?.feedback).toMatchObject([
        { outcome: "cancelled", targetThreadId: OTHER },
      ]);
    });
  });

  it("holds the exact message for a decision and makes duplicate requests and clicks idempotent", async () => {
    const pending = await run(initial(), request());
    expect(pending.events.map((e) => e.type)).toEqual(["thread.peer-message-proposed"]);
    expect(threadIn(pending.model, OTHER).messages).toHaveLength(0);
    expect(
      await refusal(pending.model, {
        type: "thread.checkpoint.revert",
        commandId: CommandId.make("rewind-pending"),
        threadId: SOURCE,
        turnCount: 0,
        createdAt: now,
      }),
    ).toContain("pending peer message");
    expect((await run(pending.model, request())).events).toEqual([]);
    expect(
      (await run(pending.model, request({ runtimeAgentId: "reconnected-native" }))).events,
    ).toEqual([]);
    expect(await refusal(pending.model, request({ mode: "quiet" }))).toContain("different message");
    const allowed = await run(pending.model, respond("allowOnce"));
    const target = threadIn(allowed.model, OTHER);
    expect(target.queuedFollowUps).toHaveLength(1);
    expect(target.queuedFollowUps![0]?.fromThread).toMatchObject({ peer: true, threadId: SOURCE });
    // A second click, from this window or another, is refused plainly; the card stays quiet.
    expect(await refusal(allowed.model, respond("allowOnce"))).toContain("already decided");
    expect(await refusal(allowed.model, respond("deny"))).toContain("already decided");
    expect(await refusal(allowed.model, request({ message: "Something else." }))).toContain(
      "different message",
    );
    const next = await run(allowed.model, request({ requestId: "new", mode: "quiet" }));
    expect(next.events.map((e) => e.type)).toEqual(["thread.peer-message-proposed"]);
    const ran = await run(allowed.model, sendQueued(target.queuedFollowUps![0]!.messageId));
    expect(ran.events.some((e) => e.type === "thread.turn-start-requested")).toBe(true);
    expect(threadIn(ran.model, OTHER).childRequests.passCeiling).toBeDefined();
  });

  it("asks again once the sender has more access than when the session was approved", async () => {
    const granted = (await run((await run(initial(), request())).model, respond("allowSession")))
      .model;
    const nextTurn = TurnId.make("wider-turn");
    // The user raises both chats to full access; the sending session stays the same.
    const wider = change(
      change(granted, SOURCE, {
        runtimeMode: "full-access",
        session: { ...sourceSession, activeTurnId: nextTurn, runtimeMode: "full-access" },
      }),
      OTHER,
      { runtimeMode: "full-access" },
    );
    const later = request({ turnId: nextTurn, requestId: "after-widening" });
    expect((await run(wider, later)).events.map((e) => e.type)).toEqual([
      "thread.peer-message-proposed",
    ]);
    // At the approved access, the session approval still applies.
    const same = change(granted, SOURCE, {
      session: { ...sourceSession, activeTurnId: nextTurn },
    });
    expect((await run(same, later)).events.map((e) => e.type)).toContain(
      "thread.peer-message-resolved",
    );
  });

  it("keeps an approved wake queued when the sender is stopped before it runs", async () => {
    const allowed = (await run((await run(initial(), request())).model, respond("allowOnce")))
      .model;
    const queuedId = threadIn(allowed, OTHER).queuedFollowUps![0]!.messageId;
    const stopped = change(allowed, SOURCE, {
      latestTurn: {
        turnId: TURN,
        state: "interrupted",
        requestedAt: now,
        startedAt: now,
        completedAt: now,
        assistantMessageId: null,
      },
    });
    const ran = await run(stopped, sendQueued(queuedId));
    expect(ran.events.some((e) => e.type === "thread.turn-start-requested")).toBe(true);
  });

  it("remembers the access at the click when a pending sender switches to Plan", async () => {
    const start = change(initial(), OTHER, { interactionMode: "plan" });
    const pending = (await run(start, request())).model;
    const lower = change(pending, SOURCE, { interactionMode: "plan" });
    const approved = (await run(lower, respond("allowSession"))).model;
    const later = request({ requestId: "later" });
    expect((await run(approved, later)).events.at(-1)?.type).toBe("thread.peer-message-resolved");
    const wider = change(approved, SOURCE, { interactionMode: "default" });
    const receipt = threadIn(approved, SOURCE).peerMessages!.receipts[0]!;
    expect(receipt.proposal.ceiling).toEqual(receipt.approvedCeiling);
    // The old server consults only this field when the application is downgraded.
    expect(withinModeCeiling(threadIn(wider, SOURCE), receipt.proposal.ceiling)).toBe(false);
    expect((await run(wider, later)).events.map((e) => e.type)).toEqual([
      "thread.peer-message-proposed",
    ]);
  });

  it("asks again for a legacy session receipt that cannot prove the click-time access", async () => {
    const asked = (await run(initial(), request())).model;
    const proposal = threadIn(asked, SOURCE).peerMessages!.pending[0]!;
    const legacy = change(asked, SOURCE, {
      peerMessages: {
        pending: [],
        inbox: [],
        receipts: [{ proposal, decision: "allowSession", createdAt: now }],
      },
    });
    expect((await run(legacy, request({ requestId: "fresh" }))).events.map((e) => e.type)).toEqual([
      "thread.peer-message-proposed",
    ]);
  });

  it("keeps settled decisions for retries throughout one sending turn", async () => {
    const first = request();
    let current = (await run((await run(initial(), first)).model, respond("deny"))).model;
    const second = request({ requestId: "once" });
    current = (await run((await run(current, second)).model, respond("allowOnce", "once"))).model;
    for (let index = 0; index < 12; index++) {
      const requestId = `more-${index}`;
      current = (
        await run((await run(current, request({ requestId }))).model, respond("deny", requestId))
      ).model;
    }
    expect(peerMessageStanding(threadIn(current, SOURCE), first.requestId)).toBe("denied");
    expect(peerMessageStanding(threadIn(current, SOURCE), second.requestId)).toBe("delivered");
    expect((await run(current, first)).events).toEqual([]);
    expect((await run(current, second)).events).toEqual([]);
    expect(threadIn(current, OTHER).queuedFollowUps).toHaveLength(1);
  });

  it("limits unanswered cards while still accepting a retry or an answer", async () => {
    let current = initial();
    for (let index = 0; index < 5; index++) {
      current = (await run(current, request({ requestId: `pending-${index}` }))).model;
    }
    expect((await run(current, request({ requestId: "pending-0" }))).events).toEqual([]);
    expect(await refusal(current, request({ requestId: "one-more" }))).toContain("waiting");
    const answered = (await run(current, respond("deny", "pending-0"))).model;
    expect((await run(answered, request({ requestId: "one-more" }))).events[0]?.type).toBe(
      "thread.peer-message-proposed",
    );
  });

  it("keeps feedback out of another participant, runtime or conversation in the same account", async () => {
    const denied = (await run((await run(initial(), request())).model, respond("deny"))).model;
    const source = threadIn(denied, SOURCE);
    const runtime: ProviderSession = {
      threadId: SOURCE,
      provider: ProviderDriverKind.make("claudeAgent"),
      providerInstanceId: model.instanceId,
      providerThreadId: "native-one",
      status: "ready",
      runtimeMode: source.runtimeMode,
      createdAt: now,
      updatedAt: now,
    };
    expect(peerFeedbackForTurn(source, null, runtime, undefined)).toMatchObject([
      { outcome: "denied" },
    ]);
    expect(
      peerFeedbackForTurn(source, ThreadParticipantId.make("other"), runtime, undefined),
    ).toEqual([]);
    expect(
      peerFeedbackForTurn(
        source,
        null,
        { ...runtime, providerThreadId: "replacement" },
        "host-runtime",
      ),
    ).toEqual([]);
    const { providerThreadId: _native, ...noNative } = runtime;
    expect(peerFeedbackForTurn(source, null, noNative, undefined)).toEqual([]);
    expect(
      peerFeedbackForTurn(source, null, { ...noNative, roomTools: true }, "replacement"),
    ).toEqual([]);
    expect(
      peerFeedbackForTurn(source, null, { ...noNative, roomTools: true }, "host-runtime"),
    ).toHaveLength(1);
  });

  it.each(["direct", "cascade"] as const)(
    "reports each queued peer wake when its destination is deleted (%s)",
    async (mode) => {
      let allowed = (await run((await run(initial(), request())).model, respond("allowSession")))
        .model;
      allowed = (await run(allowed, request({ requestId: "second" }))).model;
      const parent = ThreadId.make("family");
      if (mode === "cascade") {
        allowed = change({ ...allowed, threads: [...allowed.threads, thread(parent)] }, OTHER, {
          parentThreadId: parent,
          attachedToParent: true,
        });
      }
      const deleted = await run(allowed, {
        type: "thread.delete",
        threadId: mode === "direct" ? OTHER : parent,
        commandId: CommandId.make("delete-target"),
        ...(mode === "cascade" ? { alsoDelete: [OTHER] } : {}),
      });
      expect(threadIn(deleted.model, OTHER).deletedAt).not.toBeNull();
      const notes = threadIn(deleted.model, SOURCE).peerMessages?.feedback;
      expect(notes?.map(({ requestId, outcome }) => [requestId, outcome])).toEqual([
        [request().requestId, "cancelled"],
        ["second", "cancelled"],
      ]);
      expect(
        deleted.events.filter(
          (event) => event.type === "thread.lead-pass-recorded" && "peerFeedback" in event.payload,
        ),
      ).toHaveLength(2);
      expect(deleted.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
        false,
      );
    },
  );

  it.each(["unqueue", "stopped", "ineligible", "ceiling", "failed"] as const)(
    "keeps a private sender status for a wake the provider never accepted (%s)",
    async (reason) => {
      const allowed = (await run((await run(initial(), request())).model, respond("allowOnce")))
        .model;
      const queued = threadIn(allowed, OTHER).queuedFollowUps![0]!;
      const next =
        reason === "unqueue"
          ? await run(allowed, {
              type: "thread.follow-up.unqueue",
              commandId: CommandId.make("cancel"),
              threadId: OTHER,
              messageId: queued.messageId,
              createdAt: now,
            })
          : reason === "ineligible"
            ? await run(change(allowed, OTHER, { archivedAt: now }), sendQueued(queued.messageId))
            : await run((await run(allowed, sendQueued(queued.messageId))).model, {
                type: "thread.message.not-run",
                commandId: CommandId.make("mark"),
                threadId: OTHER,
                messageId: queued.messageId,
                reason,
                createdAt: now,
              });
      const source = threadIn(next.model, SOURCE);
      if (reason === "failed")
        expect(
          threadIn(next.model, OTHER).messages.find((m) => m.id === queued.messageId)?.notSent,
        ).toBeUndefined();
      expect(source.childRequests.pendingNotes).toEqual([]);
      expect(source.peerMessages?.feedback).toMatchObject([
        {
          requestId: request().requestId,
          sessionKey: request().expectedSessionKey,
          outcome: reason === "ceiling" || reason === "failed" ? reason : "cancelled",
        },
      ]);
      expect(next.events.some((e) => e.type === "thread.turn-start-requested")).toBe(false);
    },
  );

  it.each(["interrupted", "error"] as const)(
    "can leave a quiet note after a %s turn without waking the recipient",
    async (state) => {
      const recipient = change(initial(), OTHER, {
        latestTurn: {
          turnId: TURN,
          state,
          requestedAt: now,
          startedAt: now,
          completedAt: now,
          assistantMessageId: null,
        },
      });
      const msg = request({ mode: "quiet" });
      expect(await refusal(recipient, request())).toContain("cannot accept");
      const answered = await run((await run(recipient, msg)).model, respond("allowOnce"));
      expect(answered.events.map((e) => e.type)).toEqual([
        "thread.peer-message-received",
        "thread.peer-message-resolved",
      ]);
      expect(
        await refusal(
          change(recipient, OTHER, {
            agentRequests: { ...threadIn(recipient, OTHER).agentRequests, hold: true },
          }),
          msg,
        ),
      ).toContain("cannot accept");
    },
  );

  it("denies once, remembers a quiet send only for the same provider session, and never wakes for quiet delivery", async () => {
    const pending = (await run(initial(), request({ mode: "quiet" }))).model;
    const denied = await run(pending, respond("deny"));
    expect(threadIn(denied.model, OTHER).peerMessages?.inbox ?? []).toEqual([]);
    expect((await run(denied.model, request({ mode: "quiet" }))).events).toEqual([]);
    const granted = await run(pending, respond("allowSession"));
    expect(granted.events.map((e) => e.type)).toEqual([
      "thread.peer-message-received",
      "thread.peer-message-resolved",
    ]);
    expect(threadIn(granted.model, OTHER).peerMessages?.inbox).toMatchObject([
      { message: "Build passed." },
    ]);
    const nextTurn = TurnId.make("peer-next-turn");
    const next = change(granted.model, SOURCE, {
      session: { ...sourceSession, activeTurnId: nextTurn },
    });
    const message = request({
      turnId: nextTurn,
      runtimeAgentId: "resumed-runtime",
      requestId: "next",
      mode: "quiet",
    });
    const delivered = await run(next, message);
    expect(threadIn(delivered.model, OTHER).peerMessages?.inbox).toHaveLength(2);
    expect(threadIn(delivered.model, OTHER).session).toBeNull();
    expect(threadIn(delivered.model, OTHER).messages).toHaveLength(0);
    for (const sessionChange of [
      { providerThreadId: "another-native-id" },
      { providerInstanceId: ProviderInstanceId.make("another-account") },
    ]) {
      const fresh = change(next, SOURCE, {
        session: { ...sourceSession, activeTurnId: nextTurn, ...sessionChange },
      });
      expect(await refusal(fresh, message)).toContain("session changed");
      const expectedSessionKey = peerSenderSession(
        threadIn(fresh, SOURCE),
        message.runtimeAgentId,
      ).key;
      expect(
        (await run(fresh, { ...message, expectedSessionKey })).events.map((e) => e.type),
      ).toEqual(["thread.peer-message-proposed"]);
    }
    const second = ThreadId.make("second-sender");
    const other = {
      ...next,
      threads: [
        ...next.threads,
        thread(second, { session: { ...sourceSession, threadId: second, activeTurnId: nextTurn } }),
      ],
    };
    const secondKey = peerSenderSession(threadIn(other, second), message.runtimeAgentId).key;
    expect(
      (
        await run(other, { ...message, threadId: second, expectedSessionKey: secondKey })
      ).events.map((e) => e.type),
    ).toEqual(["thread.peer-message-proposed"]);
  });

  it.each([null, SOURCE])(
    "binds Always Allow to the host runtime when the provider supplies only %s",
    async (providerThreadId) => {
      const source = { ...sourceSession, providerThreadId };
      const start = change(initial(), SOURCE, { session: source });
      const expectedSessionKey = peerSenderSession(threadIn(start, SOURCE), "host-runtime").key;
      const pending = (await run(start, request({ expectedSessionKey }))).model;
      const granted = (await run(pending, respond("allowSession"))).model;
      const nextTurn = TurnId.make("next-host-turn");
      const next = change(granted, SOURCE, { session: { ...source, activeTurnId: nextTurn } });
      const later = request({
        requestId: "fallback-next",
        turnId: nextTurn,
        mode: "quiet",
        expectedSessionKey,
      });
      expect((await run(next, later)).events[0]?.type).toBe("thread.peer-message-received");
      expect(
        (
          await run(next, {
            ...later,
            runtimeAgentId: "replacement-runtime",
            expectedSessionKey: peerSenderSession(threadIn(next, SOURCE), "replacement-runtime")
              .key,
          })
        ).events[0]?.type,
      ).toBe("thread.peer-message-proposed");
      expect(
        await refusal(
          change(pending, SOURCE, { session: { ...source, activeTurnId: nextTurn } }),
          respond("allowSession"),
        ),
      ).toContain("session changed");
    },
  );

  describe("pending approval lifecycle", () => {
    const lifecycle = {
      commandId: CommandId.make("peer-lifecycle"),
      threadId: SOURCE,
      createdAt: now,
    };
    const setSession = (patch: Partial<OrchestrationSession>): OrchestrationCommand => ({
      ...lifecycle,
      type: "thread.session.set",
      session: { ...sourceSession, ...patch },
    });

    it.each([
      { ...lifecycle, type: "thread.turn.interrupt", turnId: TURN },
      { ...lifecycle, type: "thread.session.stop" },
      { ...lifecycle, type: "thread.archive" },
      {
        ...lifecycle,
        type: "thread.turn.complete",
        turnId: TURN,
        completedAt: now,
        state: "error",
      },
      setSession({ status: "error", activeTurnId: null, lastError: "provider failed" }),
      {
        ...lifecycle,
        type: "thread.turn.diff.complete",
        turnId: TURN,
        checkpointTurnCount: 1,
        checkpointRef: CheckpointRef.make("refs/test"),
        status: "missing",
        files: [],
        completedAt: now,
        completesTurn: true,
      },
      setSession({ status: "interrupted", activeTurnId: null }),
      setSession({ status: "stopped", activeTurnId: null }),
      setSession({ providerThreadId: "new-provider-thread" }),
      setSession({ providerInstanceId: ProviderInstanceId.make("another-account") }),
    ] satisfies OrchestrationCommand[])(
      "expires waiting cards on $type ($session.status)",
      async (command) => {
        const asked = await run(initial(), request());
        const waiting = await run(asked.model, request({ requestId: "second", mode: "quiet" }));
        const ended = await run(waiting.model, command);
        expect(threadIn(ended.model, SOURCE).peerMessages?.pending).toEqual([]);
        expect(threadIn(ended.model, SOURCE).peerMessages?.receipts).toMatchObject([
          { decision: "deny", expired: true },
          { decision: "deny", expired: true },
        ]);
        expect(peerMessageStanding(threadIn(ended.model, SOURCE), "second")).toBe("expired");
        expect(await refusal(ended.model, respond("allowSession"))).toContain("already decided");
        expect(threadIn(ended.model, OTHER).queuedFollowUps ?? []).toEqual([]);
        expect(threadIn(ended.model, OTHER).peerMessages?.inbox ?? []).toEqual([]);
        if (command.type === "thread.turn.interrupt" || command.type === "thread.session.stop") {
          expect(await refusal(ended.model, request({ requestId: "late-tool" }))).not.toBeNull();
        }
      },
    );

    it("keeps a native-session card through a successful turn, a clean idle exit, and the next turn", async () => {
      const running = await run(initial(), setSession({}));
      const asked = await run(running.model, request());
      const finished = await run(asked.model, {
        ...lifecycle,
        type: "thread.turn.complete",
        turnId: TURN,
        state: "completed",
        completedAt: now,
      });
      const ready = await run(finished.model, setSession({ status: "ready", activeTurnId: null }));
      const exited = await run(ready.model, setSession({ status: "stopped", activeTurnId: null }));
      const next = await run(exited.model, setSession({ activeTurnId: TurnId.make("later") }));
      const delayedFailure = await run(next.model, {
        ...lifecycle,
        type: "thread.turn.complete",
        turnId: TURN,
        state: "error",
        completedAt: now,
      });
      for (const result of [finished, ready, exited, next, delayedFailure]) {
        expect(threadIn(result.model, SOURCE).peerMessages?.pending).toHaveLength(1);
      }
      expect(
        threadIn((await run(next.model, respond("allowOnce"))).model, OTHER).queuedFollowUps,
      ).toHaveLength(1);
    });

    it("preserves an already-approved delivery and its grant across Stop", async () => {
      const asked = await run(initial(), request());
      const allowed = await run(asked.model, respond("allowSession"));
      const stopped = await run(allowed.model, { ...lifecycle, type: "thread.turn.interrupt" });
      expect(threadIn(stopped.model, SOURCE).peerMessages).toEqual(
        threadIn(allowed.model, SOURCE).peerMessages,
      );
      expect(threadIn(stopped.model, OTHER).queuedFollowUps).toHaveLength(1);
    });

    it("expires host-only cards when a different turn takes over", async () => {
      const fallback = { ...sourceSession, providerThreadId: null };
      const host = change(initial(), SOURCE, { session: fallback });
      const asked = await run(
        host,
        request({
          expectedSessionKey: peerSenderSession(threadIn(host, SOURCE), "host-runtime").key,
        }),
      );
      const next = await run(
        asked.model,
        setSession({ ...fallback, activeTurnId: TurnId.make("later") }),
      );
      expect(threadIn(next.model, SOURCE).peerMessages?.receipts[0]).toMatchObject({
        decision: "deny",
        expired: true,
      });
    });

    it("a delayed interrupt or failed completion for an older turn leaves the current card alone", async () => {
      const old = TurnId.make("previous");
      const asked = await run(initial(), request());
      const interrupted = await run(asked.model, {
        ...lifecycle,
        type: "thread.turn.interrupt",
        turnId: old,
      });
      const ended = await run(interrupted.model, {
        ...lifecycle,
        type: "thread.turn.complete",
        turnId: old,
        state: "error",
        completedAt: now,
      });
      expect(threadIn(ended.model, SOURCE).peerMessages?.pending).toHaveLength(1);
    });

    it.each(["thread.archive", "thread.delete"] as const)(
      "expires only cards addressed to a destination on %s",
      async (type) => {
        const base = initial();
        const asked = await run({ ...base, threads: [...base.threads, thread(CHILD)] }, request());
        const both = await run(
          asked.model,
          request({ requestId: "unaffected", targetThreadId: CHILD }),
        );
        const removed = await run(both.model, {
          type,
          threadId: OTHER,
          commandId: lifecycle.commandId,
        });
        expect(
          threadIn(removed.model, SOURCE).peerMessages?.pending.map((card) => card.requestId),
        ).toEqual(["unaffected"]);
        expect(threadIn(removed.model, SOURCE).peerMessages?.receipts[0]).toMatchObject({
          decision: "deny",
          expired: true,
        });
        expect(await refusal(removed.model, respond("allowOnce"))).toContain("already decided");
      },
    );

    it("settles cards once when a delete takes a destination and its children together", async () => {
      const base = initial();
      const parent = await run({ ...base, threads: [...base.threads, thread(CHILD)] }, request());
      const both = await run(
        parent.model,
        request({ requestId: "addressed-to-child", targetThreadId: CHILD }),
      );
      const family = change(both.model, CHILD, { parentThreadId: OTHER, attachedToParent: true });
      const deleted = await run(family, {
        type: "thread.delete",
        threadId: OTHER,
        commandId: lifecycle.commandId,
        withChildren: true,
      });
      expect(
        deleted.events.filter((event) => event.type === "thread.peer-message-resolved"),
      ).toHaveLength(2);
      expect(threadIn(deleted.model, SOURCE).peerMessages?.pending).toEqual([]);
    });
  });

  it("rechecks eligibility at the approval click and again when a queued wake could start", async () => {
    // A wake message takes as much as any message to a thread; a quiet note less.
    const longest = "a".repeat(PEER_WAKE_MESSAGE_CHAR_LIMIT);
    expect((await run(initial(), request({ message: longest }))).events[0]?.type).toBe(
      "thread.peer-message-proposed",
    );
    expect(await refusal(initial(), request({ message: longest + "a" }))).toContain("too long");
    const longestQuiet = "a".repeat(PEER_MESSAGE_CHAR_LIMIT);
    expect(
      (await run(initial(), request({ message: longestQuiet, mode: "quiet" }))).events[0]?.type,
    ).toBe("thread.peer-message-proposed");
    expect(
      await refusal(initial(), request({ message: longestQuiet + "a", mode: "quiet" })),
    ).toContain("too long");
    const pending = (await run(initial(), request())).model;
    const higher = change(pending, OTHER, { runtimeMode: "full-access" });
    expect(await refusal(higher, respond("allowOnce"))).toContain("more access");
    const bothHigher = change(higher, SOURCE, {
      runtimeMode: "full-access",
      session: { ...sourceSession, runtimeMode: "full-access" },
    });
    expect(await refusal(bothHigher, respond("allowOnce"))).toContain("requested approval");
    expect(
      await refusal(change(pending, OTHER, { archivedAt: now }), respond("allowOnce")),
    ).toContain("cannot accept");
    expect(
      await refusal(
        change(pending, SOURCE, {
          session: { ...sourceSession, providerThreadId: "different-session" },
        }),
        respond("allowOnce"),
      ),
    ).toContain("session changed");
    const queued = (await run(pending, respond("allowOnce"))).model;
    const wake = threadIn(queued, OTHER).queuedFollowUps![0]!;
    const widened = await run(
      change(queued, OTHER, { runtimeMode: "full-access" }),
      sendQueued(wake.messageId),
    );
    expect(widened.events.some((e) => e.type === "thread.turn-start-requested")).toBe(false);
    expect(
      threadIn(widened.model, OTHER).messages.find((m) => m.id === wake.messageId)?.notSent,
    ).toBe(true);
    expect(await refusal(initial(), request({ threadId: OTHER }))).toContain(
      "active sending agent",
    );
    expect(await refusal(initial(), request({ targetThreadId: SOURCE }))).toContain(
      "another thread",
    );
    expect(
      await refusal(
        change(initial(), OTHER, { projectId: ProjectId.make("different-project") }),
        request(),
      ),
    ).toContain("destination in this project");
  });
});
