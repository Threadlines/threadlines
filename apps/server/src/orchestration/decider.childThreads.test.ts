import {
  type ChildThreadLaunch,
  ChildRequestBatchId,
  ChildRequestId,
  CommandId,
  CommandRunId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EMPTY_AGENT_REQUEST_STATE,
  EnvironmentId,
  EMPTY_CHILD_REQUEST_STATE,
  EventId,
  MessageId,
  type OrchestrationCheckBack,
  type OrchestrationCommand,
  type OrchestrationCommandRun,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationSession,
  type OrchestrationThread,
  OutsideAgentConnectionId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { describe, expect, it } from "vite-plus/test";

import {
  childReportMessageId,
  childRevertRefusal,
  isCancelledReport,
} from "./childThreadDecisions.ts";
import { childDeliveryForEndedTurn } from "./childThreadDelivery.ts";
import { reportRecipient } from "./childReports.ts";
import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

const now = "2026-10-04T10:00:00.000Z";
const at = (seconds: number) => new Date(Date.parse(now) + seconds * 1000).toISOString();
const projectId = ProjectId.make("project-1");
const PARENT = ThreadId.make("parent");
const CHILD = ThreadId.make("child");
const CALLER_TURN = TurnId.make("parent-turn-1");
const PRIMARY = { participantId: null };
const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-5-5" };

function session(
  threadId: ThreadId,
  overrides: Partial<OrchestrationSession> = {},
): OrchestrationSession {
  return {
    threadId,
    status: "running",
    providerName: "claudeAgent",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
    runtimeMode: "auto-accept-edits",
    activeTurnId: CALLER_TURN,
    lastError: null,
    updatedAt: now,
    ...overrides,
  };
}

function thread(id: ThreadId, overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id,
    projectId,
    title: id === PARENT ? "Ship the 0.6 release" : "Write the changelog",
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

const launch = (overrides: Partial<ChildThreadLaunch> = {}): ChildThreadLaunch => ({
  title: "Write the changelog",
  prompt: "Write the 0.6 changelog from the merged PRs.",
  modelSelection: model,
  runtimeMode: "auto-accept-edits",
  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
  reportBack: true,
  runSetup: true,
  workspace: { kind: "worktree", projectCwd: "/repo", baseRef: "main" },
  ...overrides,
});

const REQUEST = ChildRequestId.make("request-1");
const BATCH = ChildRequestBatchId.make("batch-1");
const CHILD_MESSAGE = MessageId.make("child-message-1");

const startCommand = (
  mode: "ask" | "auto",
  overrides: Partial<ChildThreadLaunch> = {},
): Extract<OrchestrationCommand, { type: "thread.child.start" }> => ({
  type: "thread.child.start",
  commandId: CommandId.make("start"),
  threadId: PARENT,
  batchId: BATCH,
  from: PRIMARY,
  callerTurnId: CALLER_TURN,
  mode,
  children: [
    {
      requestId: REQUEST,
      childThreadId: CHILD,
      childMessageId: CHILD_MESSAGE,
      launch: launch(overrides),
    },
  ],
  createdAt: at(1),
});

type Planned = Omit<OrchestrationEvent, "sequence">;

/** Decide a command, project its events, and hand back both. */
async function run(
  current: OrchestrationReadModel,
  command: OrchestrationCommand,
): Promise<{ readonly events: ReadonlyArray<Planned>; readonly model: OrchestrationReadModel }> {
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

const refused = async (current: OrchestrationReadModel, command: OrchestrationCommand) =>
  Exit.isFailure(
    await Effect.runPromiseExit(decideOrchestrationCommand({ command, readModel: current })),
  );

const threadIn = (current: OrchestrationReadModel, id: ThreadId) => {
  const found = current.threads.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no thread ${id}`);
  return found;
};

/** A parent whose child has been created and is working on its first request. */
async function familyWithRunningChild() {
  const started = await run(
    readModel([thread(PARENT, { session: session(PARENT) })]),
    startCommand("auto"),
  );
  const created = await run(started.model, {
    type: "thread.create",
    commandId: CommandId.make("server:child-request:request-1:create"),
    threadId: CHILD,
    projectId,
    title: "Write the changelog",
    modelSelection: model,
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: null,
    worktreePath: null,
    parentThreadId: PARENT,
    parentTurnId: CALLER_TURN,
    attachedToParent: true,
    createdAt: at(2),
  });
  const turn = await run(created.model, {
    type: "thread.turn.start",
    commandId: CommandId.make("server:child-request:request-1:turn"),
    threadId: CHILD,
    message: { messageId: CHILD_MESSAGE, role: "user", text: launch().prompt, attachments: [] },
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    fromThread: { threadId: PARENT, requestId: REQUEST, kind: "request" },
    createdAt: at(3),
  });
  return turn.model;
}

const settleAnswered = (
  createdAt = at(10),
): Extract<OrchestrationCommand, { type: "thread.child-request.settle" }> => ({
  type: "thread.child-request.settle",
  commandId: CommandId.make("server:child-request:request-1:settle"),
  threadId: PARENT,
  requestId: REQUEST,
  outcome: "answered",
  reply: {
    messageId: childReportMessageId(REQUEST),
    text: "Changelog written: 14 entries.",
    turnId: TurnId.make("child-turn-1"),
  },
  createdAt,
});

describe("agent thread action requests", () => {
  const latest = (finished: boolean): NonNullable<OrchestrationThread["latestTurn"]> => ({
    turnId: CALLER_TURN,
    state: finished ? "completed" : "running",
    requestedAt: now,
    startedAt: now,
    completedAt: finished ? at(3) : null,
    assistantMessageId: finished ? MessageId.make("final-answer") : null,
  });

  const userMessage = (
    id = "user-1",
    overrides: Partial<OrchestrationThread["messages"][number]> = {},
  ): OrchestrationThread["messages"][number] => ({
    id: MessageId.make(id),
    role: "user",
    text: "Help",
    turnId: null,
    streaming: false,
    composer: "typed",
    createdAt: now,
    updatedAt: now,
    ...overrides,
  });

  const active = (overrides: Partial<OrchestrationThread> = {}) =>
    thread(PARENT, {
      session: session(PARENT),
      latestTurn: latest(false),
      messages: [userMessage()],
      ...overrides,
    });
  const settled = (id: ThreadId, overrides: Partial<OrchestrationThread> = {}) =>
    thread(id, { latestTurn: latest(true), ...overrides });

  const ask = (
    targetThreadId = PARENT,
    action: "archive" | "unarchive" | "delete" = "archive",
  ): Extract<OrchestrationCommand, { type: "thread.action.request" }> => ({
    type: "thread.action.request",
    commandId: CommandId.make("show-proposal"),
    threadId: PARENT,
    callerTurnId: CALLER_TURN,
    targetThreadId,
    action,
    from: PRIMARY,
    createdAt: at(1),
  });

  /** Simulate the completed turn boundary, leaving the recorded proposal in place. */
  function finish(current: OrchestrationReadModel) {
    return {
      ...current,
      threads: current.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              latestTurn: latest(true),
              session: session(PARENT, { status: "idle", activeTurnId: null }),
              updatedAt: at(3),
            }
          : entry,
      ),
    };
  }

  function answer(
    current: OrchestrationReadModel,
    threadId = PARENT,
    action: "archive" | "unarchive" | "delete" | "dismiss" = "archive",
  ): Extract<OrchestrationCommand, { type: "thread.action.respond" }> {
    const proposal = threadIn(current, PARENT).activities.find(
      (item) => item.kind === "thread.action-requested",
    );
    if (!proposal) throw new Error("No thread action card was recorded");
    return {
      type: "thread.action.respond",
      commandId: CommandId.make("confirm"),
      threadId,
      sourceThreadId: PARENT,
      activityId: proposal.id,
      action,
    };
  }

  it("requires both a finished reply and explicit consent before self-archive", async () => {
    const asked = await run(readModel([active()]), ask());
    expect(asked.events.map((event) => event.type)).toEqual(["thread.activity-appended"]);
    expect(threadIn(asked.model, PARENT).archivedAt).toBeNull();
    const confirm = answer(asked.model);
    expect(await refused(asked.model, confirm)).toBe(true);
    const ready = finish(asked.model);
    const done = await run(ready, confirm);
    expect(threadIn(done.model, PARENT).archivedAt).not.toBeNull();
    const restored = await run(done.model, {
      type: "thread.unarchive",
      commandId: CommandId.make("manual-restore"),
      threadId: PARENT,
    });
    expect(await refused(restored.model, confirm)).toBe(true);
  });

  it("deletes this thread only after a completed reply and its own explicit confirmation", async () => {
    const asked = await run(readModel([active()]), ask(PARENT, "delete"));
    expect(asked.events.map((event) => event.type)).toEqual(["thread.activity-appended"]);
    const confirm = answer(asked.model, PARENT, "delete");
    expect(await refused(asked.model, confirm)).toBe(true);
    const ready = finish(asked.model);
    expect(await refused(ready, answer(ready))).toBe(true);
    const dismissed = await run(ready, answer(ready, PARENT, "dismiss"));
    expect(threadIn(dismissed.model, PARENT).deletedAt).toBeNull();
    expect(await refused(dismissed.model, confirm)).toBe(true);
    const result = await run(ready, confirm);
    expect(result.events.map((event) => event.type)).toEqual([
      "thread.activity-appended",
      "thread.deleted",
    ]);
    expect(await refused(result.model, confirm)).toBe(true);
  });

  it.each([null, now])(
    "deletes one peer (archived at %s), keeping its family and files",
    async (archivedAt) => {
      const target = settled(CHILD, { archivedAt, worktreePath: "/repo/feature" });
      const member = (id: string, archivedAt: string | null) =>
        settled(ThreadId.make(id), { parentThreadId: CHILD, attachedToParent: true, archivedAt });
      const kept = member("kept", null);
      const saved = member("saved", now);
      const asked = await run(readModel([active(), target, saved, kept]), ask(CHILD, "delete"));
      const ready = finish(asked.model);
      const caller = threadIn(ready, PARENT);
      expect(caller.activities[0]?.payload).toMatchObject({
        action: "delete",
        targetThreadId: CHILD,
        ...(archivedAt ? { targetArchivedAt: archivedAt } : {}),
        children: [{ threadId: kept.id }, { threadId: saved.id, archived: true }],
      });
      const confirm = answer(ready, CHILD, "delete");
      expect(await refused(ready, { ...confirm, threadId: PARENT })).toBe(true);
      expect(await refused(ready, answer(ready, CHILD, "unarchive"))).toBe(true);
      for (const changed of [
        [target, kept],
        [target, kept, saved, member("new-child", null)],
        [target, kept, { ...saved, archivedAt: null }],
        [target, { ...kept, session: session(kept.id) }, saved],
        [{ ...target, archivedAt: at(6) }, kept, saved],
        [{ ...target, archivedAt: archivedAt ? null : now }, kept, saved],
        [{ ...target, projectId: ProjectId.make("another") }, kept, saved],
        [{ ...target, pinnedAt: at(4) }, kept, saved],
        [{ ...target, latestTurn: latest(false) }, kept, saved],
      ]) {
        expect(await refused(readModel([caller, ...changed]), confirm)).toBe(true);
      }
      const result = await run(ready, confirm);
      expect(result.events.filter((event) => event.type === "thread.deleted")).toMatchObject([
        { payload: { threadId: CHILD } },
      ]);
      for (const child of [kept, saved]) {
        expect(threadIn(result.model, child.id)).toMatchObject({
          archivedAt: child.archivedAt,
          attachedToParent: false,
          deletedAt: null,
        });
      }
      expect(threadIn(result.model, PARENT).deletedAt).toBeNull();
      expect(await refused(result.model, confirm)).toBe(true);
    },
  );

  it("expires an unanswered card when its source is manually archived and restored", async () => {
    const asked = await run(readModel([active()]), ask());
    const ready = finish(asked.model);
    const archived = await run(ready, {
      type: "thread.archive",
      commandId: CommandId.make("manual-archive"),
      threadId: PARENT,
    });
    const restored = await run(archived.model, {
      type: "thread.unarchive",
      commandId: CommandId.make("manual-restore"),
      threadId: PARENT,
    });
    expect(await refused(restored.model, answer(ready))).toBe(true);
    expect(await refused(restored.model, answer(ready, PARENT, "dismiss"))).toBe(true);
  });

  it("protects another thread's unanswered review until it is dismissed", async () => {
    const asked = await run(readModel([active()]), ask());
    const ready = finish(asked.model);
    const caller = { ...active(), id: CHILD, session: session(CHILD) };
    const peerRequest = { ...ask(PARENT), threadId: CHILD, commandId: CommandId.make("from-peer") };
    const peerView = (model: OrchestrationReadModel) =>
      readModel([threadIn(model, PARENT), caller]);
    expect(await refused(peerView(ready), peerRequest)).toBe(true);
    // Neither a failed turn nor one with no reply displayed a card to dismiss.
    for (const latestTurn of [
      { ...latest(true), state: "interrupted" as const },
      { ...latest(true), state: "error" as const },
      { ...latest(true), assistantMessageId: null },
    ]) {
      const askPeer = readModel([{ ...threadIn(ready, PARENT), latestTurn }, caller]);
      const proposed = await run(askPeer, peerRequest);
      expect(threadIn(proposed.model, CHILD).activities.at(-1)?.kind).toBe(
        "thread.action-requested",
      );
    }
    const dismissed = await run(ready, answer(ready, PARENT, "dismiss"));
    expect(await refused(peerView(dismissed.model), peerRequest)).toBe(false);
  });

  it("protects a report still owed by a child, including a late report", async () => {
    const child = settled(CHILD, { parentThreadId: PARENT, attachedToParent: true });
    const owes = {
      ...child,
      childRequests: {
        ...child.childRequests,
        owedReports: [
          { turnId: CALLER_TURN, deliveryEpoch: 0, attachmentEpoch: 0, createdAt: now },
        ],
      },
    };
    for (const target of [CHILD, PARENT]) {
      expect(await refused(readModel([active(), owes]), ask(target))).toBe(true);
      const ready = finish((await run(readModel([active(), child]), ask(target))).model);
      const late = readModel([threadIn(ready, PARENT), owes]);
      expect(await refused(late, answer(ready, target))).toBe(true);
    }
  });

  it("refuses the wrong action, target, scope, turn or identity", async () => {
    const model = readModel([active(), settled(CHILD)]);
    const outside = settled(CHILD, { projectId: ProjectId.make("different-project") });
    expect(await refused(readModel([active(), outside]), ask(CHILD))).toBe(true);
    expect(await refused(model, ask(PARENT, "unarchive"))).toBe(true);
    expect(await refused(model, { ...ask(), callerTurnId: TurnId.make("other") })).toBe(true);
    const asked = await run(model, ask(CHILD));
    expect(await refused(asked.model, ask(PARENT))).toBe(true);
    const ready = finish(asked.model);
    const confirm = answer(ready, CHILD);
    for (const change of [
      { threadId: PARENT },
      { action: "unarchive" as const },
      { action: "delete" as const },
      { activityId: EventId.make("not-the-request") },
      { sourceThreadId: CHILD },
    ]) {
      expect(await refused(ready, { ...confirm, ...change })).toBe(true);
    }
    const source = threadIn(ready, PARENT);
    for (const latestTurn of [
      { ...latest(true), turnId: TurnId.make("newer-turn") },
      { ...latest(true), state: "interrupted" as const },
      { ...latest(true), state: "error" as const },
      { ...latest(true), assistantMessageId: null },
    ]) {
      expect(await refused(readModel([{ ...source, latestTurn }, settled(CHILD)]), confirm)).toBe(
        true,
      );
    }
  });

  it.each(["interrupted", "error", null] as const)(
    "allows idle peers and attached children with last turn %s, but never their live work",
    async (state) => {
      const peer = settled(CHILD, { latestTurn: state ? { ...latest(true), state } : null });
      for (const action of ["archive", "delete"] as const) {
        for (const target of [PARENT, CHILD]) {
          const member =
            target === CHILD ? peer : { ...peer, parentThreadId: PARENT, attachedToParent: true };
          const proposed = await run(readModel([active(), member]), ask(target, action));
          const ready = finish(proposed.model);
          const confirm = answer(ready, target, action);
          const waiting = readModel([
            threadIn(ready, PARENT),
            { ...member, session: session(CHILD) },
          ]);
          expect(await refused(waiting, confirm)).toBe(true);
          const result = await run(ready, confirm);
          const child = threadIn(result.model, CHILD);
          if (action === "archive") expect(child.archivedAt).not.toBeNull();
          else if (target === CHILD) expect(child.deletedAt).not.toBeNull();
          else expect(child).toMatchObject({ deletedAt: null, attachedToParent: false });
        }
      }
    },
  );

  it("previews and rechecks independently archived children before separating them", async () => {
    const saved = settled(CHILD, {
      parentThreadId: PARENT,
      attachedToParent: true,
      archivedAt: now,
    });
    const open = settled(ThreadId.make("open"), { parentThreadId: PARENT, attachedToParent: true });
    const proposed = await run(readModel([active(), open, saved]), ask());
    const ready = finish(proposed.model);
    const source = threadIn(ready, PARENT);
    expect(source.activities[0]?.payload).toMatchObject({
      children: [
        { threadId: CHILD, title: saved.title, archived: true },
        { threadId: open.id, title: open.title },
      ],
    });
    const confirm = answer(ready);
    expect(await refused(readModel([source, open]), confirm)).toBe(true);
    expect(await refused(readModel([source, open, { ...saved, archivedAt: at(9) }]), confirm)).toBe(
      true,
    );
    expect(
      await refused(readModel([source, open, { ...saved, session: session(CHILD) }]), confirm),
    ).toBe(true);
    const result = await run(ready, confirm);
    expect(threadIn(result.model, CHILD)).toMatchObject({
      archivedAt: now,
      attachedToParent: false,
    });
    expect(threadIn(result.model, open.id).archivedWithParentAt).toBe(
      threadIn(result.model, PARENT).archivedAt,
    );
  });

  it("rejects separated live children and changed family membership without detaching anyone", async () => {
    const live = settled(CHILD, {
      parentThreadId: PARENT,
      attachedToParent: true,
      session: session(CHILD),
    });
    expect(await refused(readModel([active(), live]), ask())).toBe(true);
    const child = { ...live, session: null };
    const asked = await run(readModel([active(), child]), ask());
    const ready = finish(asked.model);
    const parent = threadIn(ready, PARENT);
    expect(parent.activities[0]?.payload).toMatchObject({
      children: [{ threadId: CHILD, title: child.title }],
    });
    const confirm = answer(ready);
    for (const replacement of [
      live,
      { ...child, pinnedAt: now },
      { ...child, title: "Renamed" },
      { ...child, attachedToParent: false },
      { ...child, archivedAt: at(2) },
    ]) {
      expect(await refused(readModel([parent, replacement]), confirm)).toBe(true);
    }
    const accepted = await run(ready, confirm);
    expect(threadIn(accepted.model, CHILD).archivedWithParentAt).toBe(
      threadIn(accepted.model, PARENT).archivedAt,
    );
  });

  it.each(["archive", "unarchive"] as const)(
    "keeps the same %s review valid when restart reorders the same children",
    async (action) => {
      const parentId = ThreadId.make("peer");
      const archivedAt = action === "archive" ? null : now;
      const peer = settled(parentId, { archivedAt });
      const child = (id: string) =>
        settled(ThreadId.make(id), {
          parentThreadId: parentId,
          attachedToParent: true,
          archivedAt,
          archivedWithParentAt: archivedAt,
        });
      const first = child("z-child");
      const second = child("a-child");
      const ready = finish(
        (await run(readModel([active(), peer, first, second]), ask(parentId, action))).model,
      );
      const caller = threadIn(ready, PARENT);
      const confirm = answer(ready, parentId, action);
      expect(caller.activities[0]?.payload).toMatchObject({
        children: expect.arrayContaining([
          expect.objectContaining({ threadId: first.id }),
          expect.objectContaining({ threadId: second.id }),
        ]),
      });
      expect(await refused(readModel([caller, peer, second, first]), confirm)).toBe(false);
      expect(await refused(readModel([caller, peer, second]), confirm)).toBe(true);
    },
  );

  it("checks pending approvals, plans, paused goals and late work before asking and accepting", async () => {
    const asked = await run(readModel([active(), settled(CHILD)]), ask(CHILD));
    const ready = finish(asked.model);
    const source = threadIn(ready, PARENT);
    const confirm = answer(ready, CHILD);
    const patches: Partial<OrchestrationThread>[] = [
      { pinnedAt: now },
      { deletedAt: now },
      { archivedAt: now },
      { latestTurn: latest(false) },
      { session: session(CHILD) },
      {
        session: session(CHILD, {
          status: "ready",
          activeTurnId: null,
          pendingBackgroundTaskCount: 1,
        }),
      },
      {
        session: session(CHILD, {
          status: "ready",
          activeTurnId: null,
          lastErrorAt: now,
          lastErrorUsageLimit: { window: "weekly", resetsAt: at(60), pendingSwitch: "only" },
        }),
      },
      {
        goal: {
          threadId: CHILD,
          status: "paused",
          objective: "Open",
          tokenBudget: null,
          tokensUsed: 0,
          timeUsedSeconds: 0,
          createdAt: now,
          updatedAt: now,
        },
      },
      { voiceActive: true },
      {
        proposedPlans: [
          {
            id: "plan",
            turnId: CALLER_TURN,
            planMarkdown: "Still needs a decision",
            implementedAt: null,
            implementationThreadId: null,
            dismissedAt: null,
            createdAt: now,
            updatedAt: now,
          },
        ],
      },
      {
        queuedFollowUps: [
          {
            messageId: MessageId.make("late-question"),
            text: "One more check",
            attachments: [],
            runtimeMode: "approval-required",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: now,
          },
        ],
      },
      ...["user-input.requested", "approval.requested"].map((kind) => ({
        activities: [
          {
            id: EventId.make("wait"),
            turnId: CALLER_TURN,
            kind,
            tone: "approval" as const,
            summary: "Needs you",
            createdAt: at(2),
            payload: { requestId: "open" },
          },
        ],
      })),
    ];
    for (const patch of patches) {
      const target = settled(CHILD, patch);
      expect(await refused(readModel([active(), target]), ask(CHILD)), JSON.stringify(patch)).toBe(
        true,
      );
      expect(await refused(readModel([source, target]), confirm), JSON.stringify(patch)).toBe(true);
    }
    for (const change of [
      { title: "New name" },
      { latestTurn: { ...latest(true), turnId: TurnId.make("new-peer-turn") } },
      { latestTurn: { ...latest(true), state: "interrupted" as const } },
    ]) {
      expect(await refused(readModel([source, settled(CHILD, change)]), confirm)).toBe(true);
    }
  });

  it("restores only the named archive and children archived with it", async () => {
    const sibling = ThreadId.make("separate");
    const taken = ThreadId.make("with-parent");
    const asked = await run(
      readModel([
        active(),
        settled(CHILD, { archivedAt: at(1) }),
        settled(taken, {
          parentThreadId: CHILD,
          archivedAt: at(1),
          archivedWithParentAt: at(1),
          attachedToParent: true,
        }),
        settled(sibling, {
          parentThreadId: CHILD,
          archivedAt: now,
          archivedWithParentAt: null,
          attachedToParent: true,
        }),
      ]),
      ask(CHILD, "unarchive"),
    );
    expect(threadIn(asked.model, CHILD).archivedAt).toEqual(at(1));
    const ready = finish(asked.model);
    const restored = await run(ready, answer(ready, CHILD, "unarchive"));
    expect(threadIn(restored.model, CHILD).archivedAt).toBeNull();
    expect(threadIn(restored.model, taken).archivedAt).toBeNull();
    expect(threadIn(restored.model, sibling).archivedAt).toEqual(now);
  });

  it("checks who started the turn before proposing an action after an automatic switch", async () => {
    const switched = userMessage("switch", {
      composer: undefined,
      trigger: "accountSwitch",
      agentModels: {
        primary: {
          modelSelection: model,
          nameIndex: 1,
          automaticSwitchFrom: ProviderInstanceId.make("other-account"),
        },
      },
    });
    const person = userMessage();
    const scheduled = userMessage("scheduled-run:task-1:slot", { composer: undefined });
    const direct = active({ messages: [person, switched] });
    const automated = active({ messages: [person, scheduled, switched] });
    for (const action of ["archive", "delete"] as const) {
      const request = ask(CHILD, action);
      const asked = await run(readModel([direct, settled(CHILD)]), request);
      expect(asked.events.map((event) => event.type)).toEqual(["thread.activity-appended"]);
      expect(await refused(readModel([automated, settled(CHILD)]), request)).toBe(true);
    }
  });

  it("refuses scheduled turns running in an existing ordinary thread", async () => {
    const scheduledTurn = active({
      messages: [
        userMessage("user-1"),
        {
          id: MessageId.make("scheduled-run:task-1:slot"),
          role: "user",
          text: "Nightly check",
          turnId: null,
          streaming: false,
          createdAt: at(1),
          updatedAt: at(1),
        },
      ],
    });
    expect(await refused(readModel([scheduledTurn, settled(CHILD)]), ask(CHILD, "archive"))).toBe(
      true,
    );
    expect(await refused(readModel([scheduledTurn, settled(CHILD)]), ask(CHILD, "delete"))).toBe(
      true,
    );
  });

  it("refuses archiving or deleting a completed child whose report is still queued in its parent", async () => {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    const callerId = ThreadId.make("independent-caller");
    const independent = {
      ...active(),
      id: callerId,
      session: session(callerId),
    };
    const model = readModel([
      ...delivered.model.threads.map((entry) =>
        entry.id === CHILD ? { ...entry, session: null } : entry,
      ),
      independent,
    ]);
    for (const action of ["archive", "delete"] as const) {
      expect(
        await refused(model, {
          ...ask(CHILD, action),
          threadId: callerId,
          commandId: CommandId.make(`ask-${action}-queued-report`),
        }),
      ).toBe(true);
    }
  });

  it("marks duplicate archived titles as ambiguous and includes archivedAt for both restore and delete", async () => {
    const first = ThreadId.make("archive-a");
    const second = ThreadId.make("archive-b");
    const unique = ThreadId.make("archive-unique");
    const archivedA = settled(first, { title: "Release prep", archivedAt: at(1) });
    const archivedB = settled(second, { title: "release prep", archivedAt: at(1) });
    const archivedUnique = settled(unique, { title: "Unique notes", archivedAt: at(1) });

    for (const action of ["unarchive", "delete"] as const) {
      const duplicate = await run(readModel([active(), archivedA, archivedB]), ask(first, action));
      expect(threadIn(duplicate.model, PARENT).activities[0]?.payload).toMatchObject({
        action,
        targetThreadId: first,
        targetArchivedAt: at(1),
        targetAmbiguous: true,
      });

      const solo = await run(readModel([active(), archivedUnique]), ask(unique, action));
      const payload = threadIn(solo.model, PARENT).activities[0]?.payload as Record<
        string,
        unknown
      >;
      expect(payload).toMatchObject({
        action,
        targetThreadId: unique,
        targetArchivedAt: at(1),
      });
      expect(payload.targetAmbiguous).toBeUndefined();
    }
  });
});

describe("decider child threads", () => {
  it("waits for the user in ask mode, and starts only after a yes", async () => {
    const asked = await run(
      readModel([thread(PARENT, { session: session(PARENT) })]),
      startCommand("ask"),
    );
    expect(
      threadIn(asked.model, PARENT).childRequests.open.map((request) => request.status),
    ).toEqual(["awaiting_user"]);

    const declined = await run(asked.model, {
      type: "thread.child-request.respond",
      commandId: CommandId.make("decline"),
      threadId: PARENT,
      batchId: BATCH,
      choice: "decline",
      createdAt: at(2),
    });
    const parent = threadIn(declined.model, PARENT);
    expect(parent.childRequests.open).toEqual([]);
    expect(parent.childRequests.pendingNotes[0]?.text).toContain("not now");

    const approved = await run(asked.model, {
      type: "thread.child-request.respond",
      commandId: CommandId.make("approve"),
      threadId: PARENT,
      batchId: BATCH,
      choice: "start",
      createdAt: at(2),
    });
    expect(threadIn(approved.model, PARENT).childRequests.open[0]?.status).toBe("starting");
  });

  it("never starts a child with more access than its parent", async () => {
    const parent = thread(PARENT, { session: session(PARENT) });
    expect(
      await refused(readModel([parent]), startCommand("auto", { runtimeMode: "full-access" })),
    ).toBe(true);
    const planning = thread(PARENT, { session: session(PARENT), interactionMode: "plan" });
    expect(await refused(readModel([planning]), startCommand("auto"))).toBe(true);
    expect(
      await refused(readModel([planning]), startCommand("auto", { interactionMode: "plan" })),
    ).toBe(false);
  });

  it("delivers an answer as a report queued for the agent that asked, and marks the child handed back", async () => {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    const parent = threadIn(delivered.model, PARENT);
    const report = parent.messages.find((message) => message.id === childReportMessageId(REQUEST));
    expect(report?.fromThread).toMatchObject({ threadId: CHILD, kind: "report" });
    expect(parent.queuedFollowUps?.map((queued) => queued.messageId)).toEqual([
      childReportMessageId(REQUEST),
    ]);
    expect(parent.childRequests.open).toEqual([]);
    expect(threadIn(delivered.model, CHILD).handedBackTurnId).toBe("child-turn-1");
  });

  it("records a report steered into the parent's running turn there, without starting another", async () => {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    const steered = await run(delivered.model, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("steer-report"),
      threadId: PARENT,
      messageId: childReportMessageId(REQUEST),
      steeredTurnId: CALLER_TURN,
      createdAt: at(12),
    });
    expect(steered.events.map((event) => event.type)).toEqual([
      "thread.follow-up-unqueued",
      "thread.message-sent",
    ]);
    const parent = threadIn(steered.model, PARENT);
    expect(parent.queuedFollowUps).toEqual([]);
    expect(
      parent.messages.find((message) => message.id === childReportMessageId(REQUEST)),
    ).toMatchObject({
      turnId: CALLER_TURN,
      fromThread: { threadId: CHILD, kind: "report" },
      createdAt: at(10),
    });
  });

  it("Stop in the parent cancels what its children owe it, and a late answer comes back to no one", async () => {
    const stopped = await run(await familyWithRunningChild(), {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop"),
      threadId: PARENT,
      createdAt: at(5),
    });
    const parent = threadIn(stopped.model, PARENT);
    expect(parent.childRequests.open).toEqual([]);
    expect(parent.childRequests.deliveryEpoch).toBe(1);
    expect(parent.childRequests.pendingNotes[0]?.text).toContain("stopped");
    expect(await refused(stopped.model, settleAnswered())).toBe(true);
  });

  it("takes back a queued report when the parent is wrapped before it is sent", async () => {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    const wrapped = await run(delivered.model, {
      type: "thread.done-override.set",
      commandId: CommandId.make("wrap"),
      threadId: PARENT,
      state: "done",
      at: at(11),
    });
    expect(threadIn(wrapped.model, PARENT).queuedFollowUps).toEqual([]);
  });

  it("refuses to send a report whose delivery went stale after it was queued", async () => {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    // Separated after the report was queued: separating takes it back, so
    // simulate one that slipped through by moving the child's attachment on.
    const moved: OrchestrationReadModel = {
      ...delivered.model,
      threads: delivered.model.threads.map((entry) =>
        entry.id === CHILD
          ? { ...entry, parentAttachmentEpoch: entry.parentAttachmentEpoch + 2 }
          : entry,
      ),
    };
    const sent = await run(moved, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("send-report"),
      threadId: PARENT,
      messageId: childReportMessageId(REQUEST),
      createdAt: at(12),
    });
    expect(sent.events.map((event) => event.type)).toEqual(["thread.follow-up-unqueued"]);
    expect(sent.events[0]?.payload).toMatchObject({ reason: "cancelled" });
  });

  it("sends a report with the parent's current access, never the access it was queued with", async () => {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    const widenedInQueue: OrchestrationReadModel = {
      ...delivered.model,
      threads: delivered.model.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              runtimeMode: "approval-required",
              session: session(PARENT, { status: "ready", activeTurnId: null }),
              queuedFollowUps: (entry.queuedFollowUps ?? []).map((queued) => ({
                ...queued,
                runtimeMode: "full-access" as const,
              })),
            }
          : entry,
      ),
    };
    const sent = await run(widenedInQueue, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("send-report"),
      threadId: PARENT,
      messageId: childReportMessageId(REQUEST),
      createdAt: at(12),
    });
    expect(sent.events.some((event) => event.type === "thread.runtime-mode-set")).toBe(false);
    expect(threadIn(sent.model, PARENT).runtimeMode).toBe("approval-required");
  });

  it("separating a child cancels its owed answer and tells the parent's agent, and put-back keeps families one level deep", async () => {
    const separated = await run(await familyWithRunningChild(), {
      type: "thread.parent-attachment.set",
      commandId: CommandId.make("separate"),
      threadId: CHILD,
      attached: false,
      createdAt: at(5),
    });
    const parent = threadIn(separated.model, PARENT);
    expect(parent.childRequests.open).toEqual([]);
    expect(parent.childRequests.pendingNotes[0]?.text).toContain("its own thread");
    expect(threadIn(separated.model, CHILD).attachedToParent).toBe(false);

    const grandchild = thread(ThreadId.make("grandchild"), {
      parentThreadId: CHILD,
      attachedToParent: true,
    });
    const withGrandchild: OrchestrationReadModel = {
      ...separated.model,
      threads: [...separated.model.threads, grandchild],
    };
    expect(
      await refused(withGrandchild, {
        type: "thread.parent-attachment.set",
        commandId: CommandId.make("put-back"),
        threadId: CHILD,
        attached: true,
        createdAt: at(6),
      }),
    ).toBe(true);
  });

  it("refuses a revert while a family still owes or works on answers", async () => {
    const family = await familyWithRunningChild();
    const revert = (threadId: ThreadId): OrchestrationCommand => ({
      type: "thread.checkpoint.revert",
      commandId: CommandId.make("revert"),
      threadId,
      turnCount: 0,
      createdAt: at(6),
    });
    expect(await refused(family, revert(PARENT))).toBe(true);
    expect(await refused(family, revert(CHILD))).toBe(true);
  });

  it("deleting a parent separates its children, or deletes them when asked to", async () => {
    const family = await familyWithRunningChild();
    const kept = await run(family, {
      type: "thread.delete",
      commandId: CommandId.make("delete"),
      threadId: PARENT,
    });
    expect(threadIn(kept.model, CHILD).attachedToParent).toBe(false);
    expect(threadIn(kept.model, CHILD).deletedAt).toBeNull();

    const both = await run(family, {
      type: "thread.delete",
      commandId: CommandId.make("delete-all"),
      threadId: PARENT,
      withChildren: true,
    });
    expect(threadIn(both.model, CHILD).deletedAt).not.toBeNull();
  });

  it("archiving a parent takes settled children along and separates live ones; unarchive brings back only its own", async () => {
    const settled = thread(ThreadId.make("settled-child"), {
      parentThreadId: PARENT,
      attachedToParent: true,
    });
    const live = thread(ThreadId.make("live-child"), {
      parentThreadId: PARENT,
      attachedToParent: true,
      session: session(ThreadId.make("live-child")),
    });
    const waiting = thread(PARENT, {
      session: session(PARENT, {
        status: "ready",
        activeTurnId: null,
        pendingBackgroundTaskCount: 1,
        awaitedBackgroundTaskCount: 1,
        awaitedBackgroundTasks: [{ kind: "command", description: "pnpm test" }],
        otherAgentsLeftRunningTasks: [
          {
            kind: "command",
            participantId: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
          },
        ],
      }),
    });
    const archived = await run(readModel([waiting, settled, live]), {
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: PARENT,
    });
    expect(threadIn(archived.model, settled.id).archivedAt).not.toBeNull();
    expect(threadIn(archived.model, live.id).archivedAt).toBeNull();
    expect(threadIn(archived.model, live.id).attachedToParent).toBe(false);

    const unarchived = await run(archived.model, {
      type: "thread.unarchive",
      commandId: CommandId.make("unarchive"),
      threadId: PARENT,
    });
    expect(threadIn(unarchived.model, settled.id).archivedAt).toBeNull();
    // The archive stopped the command it waited on, and what another agent in
    // the room had left running.
    const restored = threadIn(unarchived.model, PARENT).session;
    expect(restored).toMatchObject({
      status: "ready",
      pendingBackgroundTaskCount: 0,
      awaitedBackgroundTaskCount: 0,
      awaitedBackgroundTasks: [],
    });
    expect(restored?.otherAgentsLeftRunningTasks).toBeUndefined();
  });

  it("archiving a parent separates a child with a dev server or a terminal command still running", async () => {
    // Archiving stops each archived child's runtime and closes its terminals.
    const commandRun = (status: OrchestrationCommandRun["status"]): OrchestrationCommandRun => ({
      runId: CommandRunId.make(`run-${status}`),
      terminalId: "terminal-1",
      mode: "run",
      dialect: "posix",
      command: "pnpm dev",
      source: { kind: "message", messageId: MessageId.make("reply-1") },
      turnId: TurnId.make("child-turn-1"),
      participantId: null,
      cwd: "/repo",
      autoSend: false,
      status,
      startedAt: now,
      finishedAt: status === "finished" ? now : null,
      exitCode: status === "finished" ? 0 : null,
      error: null,
      hasOutput: true,
      heldReason: null,
      outputSentAt: null,
      outputMessageId: null,
      createdAt: now,
      updatedAt: now,
    });
    const child = (id: string, overrides: Partial<OrchestrationThread>) =>
      thread(ThreadId.make(id), { parentThreadId: PARENT, attachedToParent: true, ...overrides });
    // A dev server its agent doesn't wait on: the turn is over.
    const devServer = child("dev-server", {
      session: session(ThreadId.make("dev-server"), {
        status: "ready",
        activeTurnId: null,
        pendingBackgroundTaskCount: 1,
        awaitedBackgroundTaskCount: 0,
      }),
    });
    // One another agent in its room left on, while the last to work had nothing.
    const roomServer = child("room-server", {
      session: session(ThreadId.make("room-server"), {
        status: "ready",
        activeTurnId: null,
        otherAgentsLeftRunningTasks: [
          {
            kind: "command",
            participantId: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
          },
        ],
      }),
    });
    const inTerminal = child("in-terminal", { commandRuns: [commandRun("running")] });
    const ranEarlier = child("ran-earlier", { commandRuns: [commandRun("finished")] });
    const model = readModel([thread(PARENT), devServer, roomServer, inTerminal, ranEarlier]);
    const archived = await run(model, {
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: PARENT,
    });
    for (const live of [devServer, roomServer, inTerminal]) {
      expect(threadIn(archived.model, live.id).archivedAt).toBeNull();
      expect(threadIn(archived.model, live.id).attachedToParent).toBe(false);
    }
    expect(threadIn(archived.model, ranEarlier.id).archivedAt).not.toBeNull();
  });

  it("archiving a parent separates a child whose check-back would die with its runtime", async () => {
    const checkBack = (id: string, durable: boolean): OrchestrationCheckBack => ({
      id,
      participantId: null,
      scheduledFor: at(20 * 60),
      exact: true,
      recurring: false,
      durable,
    });
    const child = (id: string, checkBacks: ReadonlyArray<OrchestrationCheckBack>) =>
      thread(ThreadId.make(id), { parentThreadId: PARENT, attachedToParent: true, checkBacks });
    // Idle after answering, set to come back in its session.
    const willCheckBack = child("will-check-back", [checkBack("cb-soon", false)]);
    // Saved to disk: it outlives the session the archive stops.
    const savedCheckBack = child("saved-check-back", [checkBack("cb-saved", true)]);
    const archived = await run(readModel([thread(PARENT), willCheckBack, savedCheckBack]), {
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: PARENT,
    });
    const eventsFor = (id: ThreadId) =>
      archived.events
        .filter((event) => "threadId" in event.payload && event.payload.threadId === id)
        .map((event) => event.type);
    expect(eventsFor(willCheckBack.id)).toEqual(["thread.parent-attachment-set"]);
    // Archived with its parent, it owes it nothing more: its epoch moves.
    expect(eventsFor(savedCheckBack.id)).toEqual([
      "thread.archived",
      "thread.parent-attachment-set",
    ]);
    expect(threadIn(archived.model, willCheckBack.id).archivedAt).toBeNull();
  });

  it("lets only the server start a thread as another's child, and never under a child", async () => {
    const childOfChild: OrchestrationCommand = {
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId: ThreadId.make("deep"),
      projectId,
      title: "Too deep",
      modelSelection: model,
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      parentThreadId: CHILD,
      attachedToParent: true,
      createdAt: at(1),
    };
    const family = readModel([
      thread(PARENT),
      thread(CHILD, { parentThreadId: PARENT, attachedToParent: true }),
    ]);
    expect(await refused(family, childOfChild)).toBe(true);
  });

  it("runs nothing in a child before its setup is done, and never a first turn whose request was cancelled", async () => {
    const started = await run(
      readModel([thread(PARENT, { session: session(PARENT) })]),
      startCommand("auto"),
    );
    const created = await run(started.model, {
      type: "thread.create",
      commandId: CommandId.make("create-child"),
      threadId: CHILD,
      projectId,
      title: "Write the changelog",
      modelSelection: model,
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      parentThreadId: PARENT,
      parentTurnId: CALLER_TURN,
      attachedToParent: true,
      createdAt: at(2),
    });
    // The user typing into the child before its worktree exists is refused.
    expect(
      await refused(created.model, {
        type: "thread.turn.start",
        commandId: CommandId.make("user-early"),
        threadId: CHILD,
        message: { messageId: MessageId.make("early"), role: "user", text: "hi", attachments: [] },
        runtimeMode: "auto-accept-edits",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: at(3),
      }),
    ).toBe(true);
    // So is the parent's agent sending it a message.
    expect(
      await refused(created.model, {
        type: "thread.child.send",
        commandId: CommandId.make("send-early"),
        threadId: PARENT,
        requestId: ChildRequestId.make("send-1"),
        from: PRIMARY,
        callerTurnId: CALLER_TURN,
        childThreadId: CHILD,
        childMessageId: MessageId.make("send-early-message"),
        text: "Also do X",
        createdAt: at(3),
      }),
    ).toBe(true);
    // Stopped while it was set up: its first turn never starts.
    const stopped = await run(created.model, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-parent"),
      threadId: PARENT,
      createdAt: at(4),
    });
    expect(
      await refused(stopped.model, {
        type: "thread.turn.start",
        commandId: CommandId.make("server:child-request:request-1:turn"),
        threadId: CHILD,
        message: { messageId: CHILD_MESSAGE, role: "user", text: launch().prompt, attachments: [] },
        runtimeMode: "auto-accept-edits",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        fromThread: { threadId: PARENT, requestId: REQUEST, kind: "request" },
        createdAt: at(5),
      }),
    ).toBe(true);
  });

  it("never makes a child whose request was stopped while its worktree was cut, whether or not it reports back", async () => {
    for (const reportBack of [true, false]) {
      const started = await run(
        readModel([thread(PARENT, { session: session(PARENT) })]),
        startCommand("auto", { reportBack }),
      );
      const turnId = CommandId.make("server:child-request:request-1:turn");
      const childStart: OrchestrationCommand = {
        type: "thread.start",
        commandId: turnId,
        threadId: CHILD,
        create: {
          projectId,
          title: "Write the changelog",
          modelSelection: model,
          runtimeMode: "auto-accept-edits",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          branch: "threadlines/0c1d2e3f",
          worktreePath: "/repo-worktrees/0c1d2e3f",
          parentThreadId: PARENT,
          parentTurnId: CALLER_TURN,
          attachedToParent: reportBack,
          createdAt: at(1),
        },
        setupScriptClaim: {
          id: EventId.make(`setup-claim-${reportBack}`),
          tone: "info",
          kind: "setup-script.requested",
          summary: "Starting setup script",
          payload: { worktreePath: "/repo-worktrees/0c1d2e3f" },
          turnId: null,
          createdAt: at(3),
        },
        first: {
          type: "thread.turn.start",
          commandId: turnId,
          threadId: CHILD,
          message: {
            messageId: CHILD_MESSAGE,
            role: "user",
            text: launch().prompt,
            attachments: [],
          },
          runtimeMode: "auto-accept-edits",
          interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
          fromThread: { threadId: PARENT, requestId: REQUEST, kind: "request" },
          createdAt: at(3),
        },
      };
      // Not stopped: the child appears in its worktree, working on the request.
      const made = await run(started.model, childStart);
      expect(threadIn(made.model, CHILD).worktreePath).toBe("/repo-worktrees/0c1d2e3f");
      expect(threadIn(made.model, PARENT).childRequests.open[0]?.status).toBe("running");
      // Stopped first: it is never made.
      const stopped = await run(started.model, {
        type: "thread.turn.interrupt",
        commandId: CommandId.make("stop-parent"),
        threadId: PARENT,
        createdAt: at(2),
      });
      expect(await refused(stopped.model, childStart)).toBe(true);
    }
  });

  it("stopping a child still being set up settles its request, so it is never made", async () => {
    const started = await run(
      readModel([thread(PARENT, { session: session(PARENT) })]),
      startCommand("auto"),
    );
    // Its thread doesn't exist yet: a message to it waits for it to start.
    expect(
      await refused(started.model, {
        type: "thread.child.send",
        commandId: CommandId.make("send-early"),
        threadId: PARENT,
        requestId: ChildRequestId.make("send-1"),
        from: PRIMARY,
        callerTurnId: CALLER_TURN,
        childThreadId: CHILD,
        childMessageId: MessageId.make("send-early-message"),
        text: "Also do X",
        createdAt: at(2),
      }),
    ).toBe(true);
    const stopped = await run(started.model, {
      type: "thread.children.stop",
      commandId: CommandId.make("stop-child"),
      threadId: PARENT,
      childThreadIds: [CHILD],
      createdAt: at(2),
    });
    expect(threadIn(stopped.model, PARENT).childRequests.open).toEqual([]);
    expect(stopped.model.threads.some((entry) => entry.id === CHILD)).toBe(false);
  });

  it("a child whose setup failed before it was made still reports to the agent that asked, and Stop still catches it", async () => {
    const started = await run(
      readModel([thread(PARENT, { session: session(PARENT) })]),
      startCommand("auto"),
    );
    const failed = await run(started.model, {
      type: "thread.child-request.settle",
      commandId: CommandId.make("server:child-request:request-1:settle"),
      threadId: PARENT,
      requestId: REQUEST,
      outcome: "failed",
      reply: {
        messageId: childReportMessageId(REQUEST),
        text: "Couldn't start 'Write the changelog': Couldn't set up its worktree: disk full",
        turnId: null,
      },
      error: "Couldn't set up its worktree: disk full",
      createdAt: at(5),
    });
    expect(
      threadIn(failed.model, PARENT).messages.find(
        (message) => message.id === childReportMessageId(REQUEST),
      )?.fromThread,
    ).toMatchObject({ threadId: CHILD, kind: "report", neverMade: true });
    expect(failed.model.threads.some((entry) => entry.id === CHILD)).toBe(false);
    // The parent's turn has ended by now: the report goes out as its next turn.
    const idle: OrchestrationReadModel = {
      ...failed.model,
      threads: failed.model.threads.map((entry) =>
        entry.id === PARENT
          ? { ...entry, session: session(PARENT, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    };
    const sendReport = {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("send-report"),
      threadId: PARENT,
      messageId: childReportMessageId(REQUEST),
      createdAt: at(6),
    } as const;
    const sent = await run(idle, sendReport);
    expect(sent.events.map((event) => event.type)).toContain("thread.turn-start-requested");
    // Stop while that turn is prepared still catches it: with no family left
    // to move it, the delivery epoch moves for the report alone.
    const stopped = await run(sent.model, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop"),
      threadId: PARENT,
      createdAt: at(7),
    });
    const parent = threadIn(stopped.model, PARENT);
    const origin = parent.messages.find(
      (message) => message.id === childReportMessageId(REQUEST),
    )?.fromThread;
    expect(origin !== undefined && isCancelledReport(parent, origin, null)).toBe(true);
  });

  it("deleting a child that runs on its own while it is set up settles its start, so nothing reports a thread the user deleted", async () => {
    const started = await run(
      readModel([thread(PARENT, { session: session(PARENT) })]),
      startCommand("auto", { reportBack: false }),
    );
    // Made before its setup finished (as an older build did), on its own.
    const created = await run(started.model, {
      type: "thread.create",
      commandId: CommandId.make("server:child-request:request-1:create"),
      threadId: CHILD,
      projectId,
      title: "Write the changelog",
      modelSelection: model,
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: null,
      worktreePath: null,
      parentThreadId: PARENT,
      parentTurnId: CALLER_TURN,
      attachedToParent: false,
      createdAt: at(2),
    });
    const deleted = await run(created.model, {
      type: "thread.delete",
      commandId: CommandId.make("delete-child"),
      threadId: CHILD,
    });
    expect(threadIn(deleted.model, PARENT).childRequests.open).toEqual([]);
  });

  it("refuses to create a child with more access than its parent has now", async () => {
    const narrowed = readModel([thread(PARENT, { runtimeMode: "approval-required" })]);
    expect(
      await refused(narrowed, {
        type: "thread.create",
        commandId: CommandId.make("create-wide"),
        threadId: CHILD,
        projectId,
        title: "Too much access",
        modelSelection: model,
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        parentThreadId: PARENT,
        attachedToParent: true,
        createdAt: at(1),
      }),
    ).toBe(true);
  });

  it("stopping a child also cuts off an answer it had just queued for its parent", async () => {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    const stopped = await run(delivered.model, {
      type: "thread.children.stop",
      commandId: CommandId.make("stop-children"),
      threadId: PARENT,
      childThreadIds: [CHILD],
      createdAt: at(11),
    });
    expect(threadIn(stopped.model, PARENT).queuedFollowUps).toEqual([]);
    expect(threadIn(stopped.model, CHILD).parentAttachmentEpoch).toBe(1);
  });

  it("thread_stop counts the turn it cut off as handed back, so the child can wrap itself", async () => {
    const family = await familyWithRunningChild();
    const childTurn = TurnId.make("child-turn-1");
    const withTurn = (state: "running" | "completed") => ({
      ...family,
      threads: family.threads.map((entry) =>
        entry.id === CHILD
          ? {
              ...entry,
              latestTurn: {
                turnId: childTurn,
                state,
                requestedAt: at(3),
                startedAt: at(3),
                completedAt: state === "running" ? null : at(4),
                assistantMessageId: null,
              },
            }
          : entry,
      ),
    });
    const stop = {
      type: "thread.children.stop" as const,
      commandId: CommandId.make("stop-children"),
      threadId: PARENT,
      childThreadIds: [CHILD],
      createdAt: at(5),
    };
    const stopped = await run(withTurn("running"), stop);
    expect(threadIn(stopped.model, CHILD).handedBackTurnId).toBe(childTurn);
    // A turn that already finished (the user's, say) stays the user's to read.
    const idle = await run(withTurn("completed"), stop);
    expect(threadIn(idle.model, CHILD).handedBackTurnId).toBeNull();
  });

  it("a separated child keeps the parent's message still queued for it, as its own work", async () => {
    const family = await familyWithRunningChild();
    const busyChild = (model: OrchestrationReadModel) => ({
      ...model,
      threads: model.threads.map((entry) =>
        entry.id === CHILD
          ? { ...entry, session: session(CHILD, { activeTurnId: TurnId.make("child-turn-1") }) }
          : entry,
      ),
    });
    const sent = await run(busyChild(family), {
      type: "thread.child.send",
      commandId: CommandId.make("send"),
      threadId: PARENT,
      requestId: ChildRequestId.make("send-1"),
      from: PRIMARY,
      callerTurnId: CALLER_TURN,
      childThreadId: CHILD,
      childMessageId: MessageId.make("send-message"),
      text: "Also update the README",
      createdAt: at(6),
    });
    const separated = await run(sent.model, {
      type: "thread.parent-attachment.set",
      commandId: CommandId.make("separate"),
      threadId: CHILD,
      attached: false,
      createdAt: at(7),
    });
    const idle: OrchestrationReadModel = {
      ...separated.model,
      threads: separated.model.threads.map((entry) =>
        entry.id === CHILD
          ? { ...entry, session: session(CHILD, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    };
    const ran = await run(idle, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("send-queued"),
      threadId: CHILD,
      messageId: MessageId.make("send-message"),
      createdAt: at(8),
    });
    expect(ran.events.map((event) => event.type)).toContain("thread.turn-start-requested");
  });

  it("deleting a parent with its threads leaves archived children alone, separated", async () => {
    const archivedChild = thread(ThreadId.make("archived-child"), {
      parentThreadId: PARENT,
      attachedToParent: true,
      archivedAt: at(1),
    });
    const liveChild = thread(CHILD, { parentThreadId: PARENT, attachedToParent: true });
    const deleted = await run(readModel([thread(PARENT), liveChild, archivedChild]), {
      type: "thread.delete",
      commandId: CommandId.make("delete-all"),
      threadId: PARENT,
      withChildren: true,
    });
    expect(threadIn(deleted.model, CHILD).deletedAt).not.toBeNull();
    expect(threadIn(deleted.model, archivedChild.id).deletedAt).toBeNull();
    expect(threadIn(deleted.model, archivedChild.id).attachedToParent).toBe(false);
  });

  it("archiving a parent separates a child that is still being set up instead of archiving it", async () => {
    const started = await run(
      readModel([thread(PARENT, { session: session(PARENT) })]),
      startCommand("auto"),
    );
    const settingUp: OrchestrationReadModel = {
      ...started.model,
      threads: [
        ...started.model.threads,
        thread(CHILD, { parentThreadId: PARENT, attachedToParent: true }),
      ],
    };
    const archived = await run(settingUp, {
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: PARENT,
    });
    expect(threadIn(archived.model, CHILD).archivedAt).toBeNull();
    expect(threadIn(archived.model, CHILD).attachedToParent).toBe(false);
  });

  it("a user turn in a child that was finishing background work hands back its answer so far first", async () => {
    const family = await familyWithRunningChild();
    const candidateTurn = TurnId.make("child-turn-1");
    const waiting: OrchestrationReadModel = {
      ...family,
      threads: family.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              childRequests: {
                ...entry.childRequests,
                open: entry.childRequests.open.map((request) => ({
                  ...request,
                  status: "awaiting_background" as const,
                  candidateTurnId: candidateTurn,
                })),
              },
            }
          : entry.id === CHILD
            ? {
                ...entry,
                session: session(CHILD, { status: "ready", activeTurnId: null }),
                messages: [
                  ...entry.messages,
                  {
                    id: MessageId.make("child-answer"),
                    role: "assistant" as const,
                    text: "Started two helpers; waiting on them.",
                    turnId: candidateTurn,
                    streaming: false,
                    createdAt: at(4),
                    updatedAt: at(4),
                  },
                ],
              }
            : entry,
      ),
    };
    const userTurn = await run(waiting, {
      type: "thread.turn.start",
      commandId: CommandId.make("user-turn"),
      threadId: CHILD,
      message: {
        messageId: MessageId.make("user-message"),
        role: "user",
        text: "Also do X",
        attachments: [],
      },
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: at(8),
    });
    const parent = threadIn(userTurn.model, PARENT);
    expect(parent.childRequests.open).toEqual([]);
    expect(
      parent.messages.find((message) => message.id === childReportMessageId(REQUEST))?.text,
    ).toContain("waiting on them");
  });
});

// ---------------------------------------------------------------------------
// Children on a linked computer
// ---------------------------------------------------------------------------

const MAC_MINI = EnvironmentId.make("env-mac-mini");
const REMOTE_CHILD = ThreadId.make("remote-child");
const remoteTarget = {
  environmentId: MAC_MINI,
  label: "Mac mini",
  threadId: REMOTE_CHILD,
  status: "accepted" as const,
};

/** A parent whose child on a linked computer has started and is working. */
async function familyWithRemoteChild() {
  const started = await run(readModel([thread(PARENT, { session: session(PARENT) })]), {
    ...startCommand("auto"),
    children: [
      {
        requestId: REQUEST,
        childThreadId: REMOTE_CHILD,
        childMessageId: CHILD_MESSAGE,
        launch: launch({
          workspace: { kind: "remote", projectKey: "github.com/x/y", checkout: "worktree" },
          target: { environmentId: MAC_MINI, label: "Mac mini" },
        }),
      },
    ],
  });
  const accepted = await run(started.model, {
    type: "thread.child-request.update",
    commandId: CommandId.make("remote-accepted"),
    threadId: PARENT,
    requestId: REQUEST,
    status: "running",
    remote: remoteTarget,
    createdAt: at(2),
  });
  const recorded = await run(accepted.model, {
    type: "thread.remote-child.update",
    commandId: CommandId.make("remote-child"),
    threadId: PARENT,
    child: {
      environmentId: MAC_MINI,
      label: "Mac mini",
      threadId: REMOTE_CHILD,
      handle: "Claude",
      title: "Write the changelog",
      attachmentEpoch: 0,
      cachedStatus: "working",
      updatedAt: at(2),
    },
    createdAt: at(2),
  });
  return { started, model: recorded.model };
}

describe("decider child threads in another thread's checkout", () => {
  const CODER = ThreadId.make("coder");
  const ARCHITECT = ThreadId.make("architect");
  const ours = { parentThreadId: PARENT, attachedToParent: true };
  const coderCheckout = {
    threadId: CODER,
    title: "Build the retry",
    worktreePath: "/worktrees/coder",
    branch: "feature/retry",
  };
  const inCoderCheckout: Partial<ChildThreadLaunch> = {
    workspace: { kind: "project_folder" },
    runSetup: false,
    checkout: coderCheckout,
  };
  /** A parent mid-turn with a finished coder in its own worktree and an architect in the project folder. */
  const family = (architect: Partial<OrchestrationThread> = {}) =>
    readModel([
      thread(PARENT, { session: session(PARENT) }),
      thread(CODER, { ...ours, worktreePath: "/worktrees/coder", branch: "feature/retry" }),
      thread(ARCHITECT, { ...ours, ...architect }),
    ]);
  const sendToArchitect = (
    checkout: typeof coderCheckout,
  ): Extract<OrchestrationCommand, { type: "thread.child.send" }> => ({
    type: "thread.child.send",
    commandId: CommandId.make("send-architect"),
    threadId: PARENT,
    requestId: ChildRequestId.make("send-architect"),
    from: PRIMARY,
    callerTurnId: CALLER_TURN,
    childThreadId: ARCHITECT,
    childMessageId: MessageId.make("architect-message"),
    text: "Does the build match the design?",
    checkout,
    createdAt: at(2),
  });

  it("starts a thread only in the checkout of its parent or a sibling, with nothing of its own", async () => {
    const started = await run(family(), startCommand("auto", inCoderCheckout));
    expect(threadIn(started.model, PARENT).childRequests.open[0]?.launch?.checkout).toEqual(
      coderCheckout,
    );
    // A checkout that is lent comes with no worktree or setup of the thread's own.
    expect(
      await refused(family(), startCommand("auto", { ...inCoderCheckout, runSetup: true })),
    ).toBe(true);
    expect(
      await refused(family(), startCommand("auto", { checkout: coderCheckout, runSetup: false })),
    ).toBe(true);
    // Nor is a thread outside the family's ever lent.
    const stranger = readModel([
      thread(PARENT, { session: session(PARENT) }),
      thread(CODER, { worktreePath: "/worktrees/coder" }),
    ]);
    expect(await refused(stranger, startCommand("auto", inCoderCheckout))).toBe(true);
  });

  it("makes the thread a guest in that worktree until it moves somewhere else", async () => {
    const created = await run(family(), {
      type: "thread.create",
      commandId: CommandId.make("create-reviewer"),
      threadId: CHILD,
      projectId,
      title: "Review the retry",
      modelSelection: model,
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      branch: "feature/retry",
      worktreePath: "/worktrees/coder",
      worktreeOrigin: { kind: "thread", threadId: CODER },
      ...ours,
      parentTurnId: CALLER_TURN,
      createdAt: at(2),
    });
    expect(threadIn(created.model, CHILD)).toMatchObject({
      worktreePath: "/worktrees/coder",
      worktreeOrigin: { kind: "thread", threadId: CODER },
    });
    // A branch-only update (the owner's rename, followed) keeps it a guest.
    const renamed = await run(created.model, {
      type: "thread.meta.update",
      commandId: CommandId.make("follow-rename"),
      threadId: CHILD,
      branch: "feature/retry-backoff",
      worktreePath: "/worktrees/coder",
    });
    expect(threadIn(renamed.model, CHILD).worktreeOrigin).toEqual({
      kind: "thread",
      threadId: CODER,
    });
    // The user moving it to the project folder ends the stay.
    const moved = await run(renamed.model, {
      type: "thread.checkout.select",
      commandId: CommandId.make("move-reviewer"),
      threadId: CHILD,
      branch: "main",
      worktreePath: null,
    });
    expect(threadIn(moved.model, CHILD)).toMatchObject({
      worktreePath: null,
      worktreeOrigin: null,
    });
    // Only a thread another thread started is ever a guest.
    expect(
      await refused(family(), {
        type: "thread.create",
        commandId: CommandId.make("create-loose"),
        threadId: CHILD,
        projectId,
        title: "Loose",
        modelSelection: model,
        runtimeMode: "auto-accept-edits",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: "feature/retry",
        worktreePath: "/worktrees/coder",
        worktreeOrigin: { kind: "thread", threadId: CODER },
        createdAt: at(2),
      }),
    ).toBe(true);
  });

  it("moves an idle child into the checkout before its message, and never a busy one", async () => {
    const sent = await run(family(), sendToArchitect(coderCheckout));
    const architect = threadIn(sent.model, ARCHITECT);
    expect(architect).toMatchObject({
      worktreePath: "/worktrees/coder",
      branch: "feature/retry",
      worktreeOrigin: { kind: "thread", threadId: CODER },
    });
    expect(architect.queuedFollowUps?.map((entry) => entry.text)).toEqual([
      "Does the build match the design?",
    ]);
    // The move is decided before the message that is read there, and stays
    // on the thread's record: no revert reaches back past it.
    expect(sent.events.map((event) => event.type)).toEqual([
      "thread.meta-updated",
      "thread.activity-appended",
      "thread.child-request-submitted",
      "thread.message-sent",
      "thread.follow-up-queued",
    ]);
    expect(architect.activities.at(-1)).toMatchObject({
      kind: "thread.checkout.moved",
      summary: "Moved into the checkout of 'Build the retry'",
      payload: { ownerThreadId: CODER, fromWorktreePath: null, toWorktreePath: "/worktrees/coder" },
    });

    // Its first message still waits to run, so a second move is refused.
    expect(
      await refused(sent.model, {
        ...sendToArchitect(coderCheckout),
        commandId: CommandId.make("send-architect-again"),
        requestId: ChildRequestId.make("send-architect-again"),
        childMessageId: MessageId.make("architect-message-again"),
      }),
    ).toBe(true);

    const busy = family({ session: session(ARCHITECT, { activeTurnId: TurnId.make("turn-a") }) });
    expect(await refused(busy, sendToArchitect(coderCheckout))).toBe(true);
    // Idle, but with a dev server left running: its session would stay where
    // it is, and read the message there.
    const servesStill = family({
      session: session(ARCHITECT, {
        status: "ready",
        activeTurnId: null,
        pendingBackgroundTaskCount: 1,
        awaitedBackgroundTaskCount: 0,
      }),
    });
    expect(await refused(servesStill, sendToArchitect(coderCheckout))).toBe(true);
    // Nor when another agent in its room left it: that one's session would.
    const roomServesStill = family({
      session: session(ARCHITECT, {
        status: "ready",
        activeTurnId: null,
        otherAgentsLeftRunningTasks: [
          {
            kind: "command",
            participantId: ThreadParticipantId.make("7a0b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d"),
          },
        ],
      }),
    });
    expect(await refused(roomServesStill, sendToArchitect(coderCheckout))).toBe(true);
    // The coder took up work again between the call and the decision.
    const coderWorking = readModel([
      thread(PARENT, { session: session(PARENT) }),
      thread(CODER, {
        ...ours,
        worktreePath: "/worktrees/coder",
        session: session(CODER, { activeTurnId: TurnId.make("coder-turn") }),
      }),
      thread(ARCHITECT, ours),
    ]);
    expect(await refused(coderWorking, sendToArchitect(coderCheckout))).toBe(true);
    // A thread is never moved into its own checkout.
    expect(
      await refused(family(), sendToArchitect({ ...coderCheckout, threadId: ARCHITECT })),
    ).toBe(true);
  });
});

describe("decider threads in a worktree the repository already had", () => {
  const pickUp = (
    overrides: Partial<Extract<OrchestrationCommand, { type: "thread.create" }>> = {},
  ): Extract<OrchestrationCommand, { type: "thread.create" }> => ({
    type: "thread.create",
    commandId: CommandId.make("pick-up"),
    threadId: CHILD,
    projectId,
    title: "Checkout retry",
    modelSelection: model,
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    branch: "fix/checkout-retry",
    worktreePath: "/code/shop-checkout-retry",
    worktreeOrigin: { kind: "existing" },
    createdAt: at(1),
    ...overrides,
  });

  it("makes the thread a guest there with no thread starting it, and never in the project folder", async () => {
    const picked = await run(readModel([]), pickUp());
    expect(threadIn(picked.model, CHILD)).toMatchObject({
      worktreePath: "/code/shop-checkout-retry",
      branch: "fix/checkout-retry",
      worktreeOrigin: { kind: "existing" },
      parentThreadId: null,
    });
    // The project folder is nobody's to be a guest in.
    expect(await refused(readModel([]), pickUp({ worktreePath: null }))).toBe(true);
    expect(await refused(readModel([]), pickUp({ worktreePath: "/repo" }))).toBe(true);
  });

  it("makes a saved thread a guest when the user moves it into one, until it leaves", async () => {
    const select = (
      worktreePath: string | null,
    ): Extract<OrchestrationCommand, { type: "thread.checkout.select" }> => ({
      type: "thread.checkout.select",
      commandId: CommandId.make(`select-${worktreePath ?? "root"}`),
      threadId: PARENT,
      branch: worktreePath === null ? "main" : "fix/checkout-retry",
      worktreePath,
      existingWorktree: true,
    });
    const moved = await run(readModel([thread(PARENT)]), select("/code/shop-checkout-retry"));
    expect(threadIn(moved.model, PARENT)).toMatchObject({
      worktreePath: "/code/shop-checkout-retry",
      worktreeOrigin: { kind: "existing" },
    });
    // Back in the project folder it is nobody's guest, whatever the client says.
    const back = await run(moved.model, select(null));
    expect(threadIn(back.model, PARENT)).toMatchObject({
      worktreePath: null,
      worktreeOrigin: null,
    });
  });
});

describe("decider child threads on a linked computer", () => {
  it("keeps a start for a linked computer on the parent only, waiting to be sent", async () => {
    const { started, model: family } = await familyWithRemoteChild();
    expect(new Set(started.events.map((event) => event.aggregateId))).toEqual(new Set([PARENT]));
    expect(started.events[0]?.payload).toMatchObject({
      request: { remote: { environmentId: MAC_MINI, status: "sending", threadId: null } },
    });
    expect(family.threads.some((entry) => entry.id === REMOTE_CHILD)).toBe(false);
    expect(threadIn(family, PARENT).childRequests.remoteChildren?.[0]?.threadId).toBe(REMOTE_CHILD);
  });

  it("delivers a linked computer's answer as a report from that computer, writing nothing else", async () => {
    const { model: family } = await familyWithRemoteChild();
    const delivered = await run(family, settleAnswered());
    expect(delivered.events.map((event) => event.type)).toEqual([
      // The parent's record of the child is dated when its work for the
      // parent ended, so its family can wrap it up (FamilyRemoteChild).
      "thread.remote-child-updated",
      "thread.child-request-settled",
      "thread.message-sent",
      "thread.follow-up-queued",
    ]);
    const parent = threadIn(delivered.model, PARENT);
    expect(parent.childRequests.remoteChildren?.[0]).toMatchObject({
      cachedStatus: "working",
      updatedAt: at(10),
    });
    const report = parent.messages.find((message) => message.id === childReportMessageId(REQUEST));
    expect(report?.fromThread).toMatchObject({
      threadId: REMOTE_CHILD,
      kind: "report",
      environmentId: MAC_MINI,
      attachmentEpoch: 0,
    });
    // The child record outlives the request, for thread_read and thread_send.
    expect(parent.childRequests.open).toEqual([]);
    expect(parent.childRequests.remoteChildren?.map((child) => child.threadId)).toEqual([
      REMOTE_CHILD,
    ]);
  });

  it("drops a linked computer's report whose epoch went stale before it was sent", async () => {
    const { model: family } = await familyWithRemoteChild();
    const delivered = await run(family, settleAnswered());
    const moved: OrchestrationReadModel = {
      ...delivered.model,
      threads: delivered.model.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              childRequests: { ...entry.childRequests, deliveryEpoch: 1 },
            }
          : entry,
      ),
    };
    const sent = await run(moved, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("send-report"),
      threadId: PARENT,
      messageId: childReportMessageId(REQUEST),
      createdAt: at(12),
    });
    expect(sent.events.map((event) => event.type)).toEqual(["thread.follow-up-unqueued"]);
    expect(sent.events[0]?.payload).toMatchObject({ reason: "cancelled" });
  });

  it("Stop in the parent settles the request and owes the linked computer a cancel that stops it there", async () => {
    const { model: family } = await familyWithRemoteChild();
    const stopped = await run(family, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop"),
      threadId: PARENT,
      createdAt: at(5),
    });
    const parent = threadIn(stopped.model, PARENT);
    expect(parent.childRequests.open).toEqual([]);
    expect(parent.childRequests.remoteCancels).toEqual([
      {
        requestId: REQUEST,
        environmentId: MAC_MINI,
        threadId: REMOTE_CHILD,
        cancelRequest: true,
        stopThread: true,
        createdAt: at(5),
      },
    ]);
    // Its answer, arriving after Stop, comes back to no one.
    expect(await refused(stopped.model, settleAnswered())).toBe(true);
    // Once the linked computer confirmed, the cancel leaves the outbox.
    const confirmed = await run(stopped.model, {
      type: "thread.remote-cancels.delivered",
      commandId: CommandId.make("cancels-delivered"),
      threadId: PARENT,
      requestIds: [REQUEST],
      createdAt: at(6),
    });
    expect(threadIn(confirmed.model, PARENT).childRequests.remoteCancels).toEqual([]);
  });

  it.each([
    { name: "Stop in the parent", type: "thread.turn.interrupt" as const },
    { name: "Stop working threads", type: "thread.children.stop" as const },
  ])(
    "$name reaches a child there with only a dev server left, once, when its computer says so",
    async ({ type }) => {
      const { model: family } = await familyWithRemoteChild();
      const answered = (await run(family, settleAnswered())).model;
      const stop = (id: string): OrchestrationCommand => ({
        type,
        commandId: CommandId.make(id),
        threadId: PARENT,
        createdAt: at(12),
      });
      const said = async (running: boolean | undefined, model = answered) =>
        (
          await run(model, {
            type: "thread.remote-child.update",
            commandId: CommandId.make("child-state"),
            threadId: PARENT,
            child: {
              ...threadIn(model, PARENT).childRequests.remoteChildren![0]!,
              cachedStatus: "idle",
              filing: {
                handedBackAt: null,
                pinned: false,
                override: null,
                lastActivityAt: at(10),
                seenAt: null,
                unseen: false,
                waiting: false,
                archived: false,
                ...(running !== undefined ? { running } : {}),
              },
            },
            createdAt: at(11),
          })
        ).model;
      const owed = (model: OrchestrationReadModel) =>
        threadIn(model, PARENT).childRequests.remoteCancels ?? [];
      const saysRunning = (model: OrchestrationReadModel) =>
        threadIn(model, PARENT).childRequests.remoteChildren?.[0]?.filing?.running;
      const stopIfAny = async (model: OrchestrationReadModel, id: string) =>
        type === "thread.children.stop" && (await refused(model, stop(id)))
          ? model
          : (await run(model, stop(id))).model;

      const stopped = await stopIfAny(await said(true), "stop");
      expect(owed(stopped)).toMatchObject([
        {
          environmentId: MAC_MINI,
          threadId: REMOTE_CHILD,
          cancelRequest: false,
          stopThread: true,
        },
      ]);
      // The count behind the Stop buttons drops at once.
      expect(saysRunning(stopped)).toBe(false);
      // Pressed again before that computer answered: it is already told, also
      // when what it said before it was told arrives late.
      expect(owed(await stopIfAny(stopped, "stop-again"))).toHaveLength(1);
      const late = await said(true, stopped);
      expect(saysRunning(late)).toBe(false);
      expect(owed(await stopIfAny(late, "stop-late"))).toHaveLength(1);
      // Asked for more meanwhile. A request that computer took stops the
      // child with its cancel; one still on its way may be cancelled before it
      // arrives, so the child is stopped by name too. Either way, once.
      const SEND = ChildRequestId.make("send-1");
      const asked = (
        await run(await said(true), {
          type: "thread.child.send",
          commandId: CommandId.make("send"),
          threadId: PARENT,
          requestId: SEND,
          from: PRIMARY,
          callerTurnId: CALLER_TURN,
          childThreadId: REMOTE_CHILD,
          childMessageId: MessageId.make("send-message-1"),
          text: "Add the security fixes too.",
          createdAt: at(12),
        })
      ).model;
      const taken = (
        await run(asked, {
          type: "thread.child-request.update",
          commandId: CommandId.make("send-taken"),
          threadId: PARENT,
          requestId: SEND,
          status: "queued",
          remote: {
            environmentId: MAC_MINI,
            label: "Mac mini",
            threadId: REMOTE_CHILD,
            status: "accepted",
          },
          createdAt: at(12),
        })
      ).model;
      for (const [model, cancelsRequest] of [
        [asked, [true, false]],
        [taken, [true]],
      ] as const) {
        const once = await stopIfAny(model, "stop-asked");
        expect(owed(once).map((cancel) => cancel.cancelRequest)).toEqual(cancelsRequest);
        expect(owed(await stopIfAny(once, "stop-asked-again"))).toHaveLength(cancelsRequest.length);
      }
      // Nothing running there, or an older computer that doesn't say.
      for (const running of [false, undefined]) {
        expect(owed(await stopIfAny(await said(running), "stop-quiet"))).toEqual([]);
      }
    },
  );

  it("thread_stop on a child there cuts off its answers and owes that computer a stop", async () => {
    const { model: family } = await familyWithRemoteChild();
    const stopped = await run(family, {
      type: "thread.children.stop",
      commandId: CommandId.make("children-stop"),
      threadId: PARENT,
      childThreadIds: [REMOTE_CHILD],
      createdAt: at(5),
    });
    // Nothing is stopped here: the child isn't here.
    expect(stopped.events.some((event) => event.type === "thread.session-stop-requested")).toBe(
      false,
    );
    const parent = threadIn(stopped.model, PARENT);
    expect(parent.childRequests.open).toEqual([]);
    expect(parent.childRequests.remoteChildren?.[0]?.attachmentEpoch).toBe(1);
    expect(parent.childRequests.remoteCancels?.[0]).toMatchObject({
      requestId: REQUEST,
      stopThread: true,
      threadId: REMOTE_CHILD,
    });
  });

  it("keeps a message to a child there on the parent, with its text, until that computer has it", async () => {
    const { model: family } = await familyWithRemoteChild();
    const answered = await run(family, settleAnswered());
    const SEND = ChildRequestId.make("send-1");
    const sent = await run(answered.model, {
      type: "thread.child.send",
      commandId: CommandId.make("send"),
      threadId: PARENT,
      requestId: SEND,
      from: PRIMARY,
      callerTurnId: CALLER_TURN,
      childThreadId: REMOTE_CHILD,
      childMessageId: MessageId.make("send-message-1"),
      text: "Add the security fixes too.",
      steer: true,
      createdAt: at(13),
    });
    expect(new Set(sent.events.map((event) => event.aggregateId))).toEqual(new Set([PARENT]));
    expect(threadIn(sent.model, PARENT).childRequests.open[0]).toMatchObject({
      requestId: SEND,
      kind: "send",
      status: "queued",
      text: "Add the security fixes too.",
      steer: true,
      remote: { environmentId: MAC_MINI, threadId: REMOTE_CHILD, status: "sending" },
    });
  });

  it("only the thread a link started takes that computer's message, and keeps where it came from", async () => {
    const origin = {
      linkDeviceId: "device-windows",
      environmentId: EnvironmentId.make("env-windows"),
      environmentLabel: "Windows PC",
      threadId: ThreadId.make("windows-parent"),
      threadTitle: "Ship the 0.6 release",
    };
    const queue = (threadId: ThreadId): OrchestrationCommand => ({
      type: "thread.remote-request.queue",
      commandId: CommandId.make(`queue-${threadId}`),
      threadId,
      messageId: MessageId.make("remote-message-1"),
      text: "Add the security fixes too.",
      fromThread: {
        threadId: origin.threadId,
        requestId: ChildRequestId.make("send-1"),
        kind: "request",
        environmentId: origin.environmentId,
      },
      createdAt: at(1),
    });
    const current = readModel([thread(CHILD, { remoteOrigin: origin }), thread(PARENT)]);
    expect(await refused(current, queue(PARENT))).toBe(true);
    const queued = await run(current, queue(CHILD));
    expect(queued.events.map((event) => event.type)).toEqual([
      "thread.message-sent",
      "thread.follow-up-queued",
    ]);
    expect(threadIn(queued.model, CHILD).queuedFollowUps?.[0]?.fromThread).toMatchObject({
      environmentId: origin.environmentId,
      kind: "request",
    });
  });

  it("a linked computer's message goes into the running turn only where that turn may take it", async () => {
    const origin = {
      linkDeviceId: "device-windows",
      environmentId: EnvironmentId.make("env-windows"),
      environmentLabel: "Windows PC",
      threadId: ThreadId.make("windows-parent"),
      threadTitle: "Ship the 0.6 release",
    };
    const MESSAGE = MessageId.make("remote-message-1");
    const queue = (steer: boolean): OrchestrationCommand => ({
      type: "thread.remote-request.queue",
      commandId: CommandId.make("queue"),
      threadId: CHILD,
      messageId: MESSAGE,
      text: "Stop, wrong approach.",
      fromThread: {
        threadId: origin.threadId,
        requestId: ChildRequestId.make("send-1"),
        kind: "request",
        environmentId: origin.environmentId,
      },
      requestCeiling: { runtimeMode: "auto", interactionMode: "default" },
      ...(steer ? { steer: true as const } : {}),
      createdAt: at(1),
    });
    const running = readModel([
      thread(CHILD, {
        remoteOrigin: origin,
        runtimeMode: "auto",
        session: session(CHILD, { runtimeMode: "auto", activeTurnId: TurnId.make("turn-1") }),
      }),
    ]);
    const sent = (await run(running, queue(true))).model;
    expect(threadIn(sent, CHILD).queuedFollowUps).toMatchObject([
      { messageId: MESSAGE, steer: true, steerTurnId: "turn-1" },
    ]);
    const recordSteer: OrchestrationCommand = {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("record-steer"),
      threadId: CHILD,
      messageId: MESSAGE,
      steeredTurnId: TurnId.make("turn-1"),
      createdAt: at(2),
    };
    const taken = await run(sent, recordSteer);
    // Its request is the ledger's to settle: nothing else is written here.
    expect(taken.events.map((event) => event.type)).toEqual([
      "thread.follow-up-unqueued",
      "thread.message-sent",
    ]);
    expect(threadIn(taken.model, CHILD).messages.at(-1)).toMatchObject({
      id: MESSAGE,
      turnId: "turn-1",
      fromThread: { environmentId: origin.environmentId },
    });

    // A long turn pushed it out of the messages kept here: which turn took it is still written.
    const pushedOut = await run(
      {
        ...sent,
        threads: sent.threads.map((entry) =>
          entry.id === CHILD ? { ...entry, messages: [] } : entry,
        ),
      },
      recordSteer,
    );
    expect(threadIn(pushedOut.model, CHILD).messages).toMatchObject([
      {
        id: MESSAGE,
        text: "Stop, wrong approach.",
        turnId: "turn-1",
        fromThread: { requestId: "send-1", environmentId: origin.environmentId },
        requestCeiling: { runtimeMode: "auto" },
      },
    ]);

    const steers = async (patch: (child: OrchestrationThread) => Partial<OrchestrationThread>) =>
      !(await refused(
        {
          ...sent,
          threads: sent.threads.map((entry) =>
            entry.id === CHILD ? { ...entry, ...patch(entry) } : entry,
          ),
        },
        recordSteer,
      ));
    expect(await steers(() => ({}))).toBe(true);
    // Another turn runs now.
    expect(
      await steers((child) => ({
        session: { ...child.session!, activeTurnId: TurnId.make("turn-2") },
      })),
    ).toBe(false);
    // The user here gave the thread, or only its running turn, more access than the sender has.
    expect(await steers(() => ({ runtimeMode: "full-access" }))).toBe(false);
    expect(
      await steers((child) => ({ session: { ...child.session!, runtimeMode: "full-access" } })),
    ).toBe(false);

    // One that waits goes in when the user here says so.
    const waiting = (await run(running, queue(false))).model;
    expect(threadIn(waiting, CHILD).queuedFollowUps?.[0]?.steer).toBeUndefined();
    const marked = await run(waiting, {
      type: "thread.follow-up.send-now",
      commandId: CommandId.make("steer-now"),
      threadId: CHILD,
      messageId: MESSAGE,
      createdAt: at(2),
    });
    expect(threadIn(marked.model, CHILD).queuedFollowUps).toMatchObject([
      { messageId: MESSAGE, steer: true, steerTurnId: "turn-1" },
    ]);
  });

  it("keeps the user's Wrap up of a child there on the parent's record, and only for its own child", async () => {
    const { model: family } = await familyWithRemoteChild();
    const override = { state: "done" as const, at: at(20) };
    const wrapped = await run(family, {
      type: "thread.remote-child.done-override.set",
      commandId: CommandId.make("wrap-remote-child"),
      threadId: PARENT,
      environmentId: MAC_MINI,
      childThreadId: REMOTE_CHILD,
      ...override,
    });
    expect(threadIn(wrapped.model, PARENT).childRequests.remoteChildren?.[0]).toMatchObject({
      cachedStatus: "working",
      override,
    });
    // News of the child read before the click can't take the click back.
    const news = await run(wrapped.model, {
      type: "thread.remote-child.update",
      commandId: CommandId.make("remote-child-news"),
      threadId: PARENT,
      child: {
        environmentId: MAC_MINI,
        label: "Mac mini",
        threadId: REMOTE_CHILD,
        handle: "Claude",
        title: "Write the changelog",
        attachmentEpoch: 0,
        cachedStatus: "idle",
        updatedAt: at(21),
      },
      createdAt: at(21),
    });
    expect(threadIn(news.model, PARENT).childRequests.remoteChildren?.[0]).toMatchObject({
      cachedStatus: "idle",
      override,
    });
    expect(
      await refused(family, {
        type: "thread.remote-child.done-override.set",
        commandId: CommandId.make("wrap-someone-elses"),
        threadId: PARENT,
        environmentId: MAC_MINI,
        childThreadId: ThreadId.make("not-its-child"),
        ...override,
      }),
    ).toBe(true);
  });
});

describe("decider on a child's computer", () => {
  const latestTurn = (turnId: string, state: "running" | "completed") => ({
    turnId: TurnId.make(turnId),
    state,
    requestedAt: at(1),
    startedAt: at(1),
    completedAt: state === "running" ? null : at(5),
    assistantMessageId: null,
  });
  const record = (turnId: string, commandId: string) => ({
    type: "thread.remote-handed-back.record" as const,
    commandId: CommandId.make(commandId),
    threadId: CHILD,
    turnId: TurnId.make(turnId),
    createdAt: at(10),
  });

  it("marks a thread's answer handed back only while that turn is its newest", async () => {
    const ended = readModel([thread(CHILD, { latestTurn: latestTurn("turn-2", "completed") })]);
    const handedBack = await run(ended, record("turn-2", "hand-back-2"));
    expect(threadIn(handedBack.model, CHILD)).toMatchObject({
      handedBackTurnId: "turn-2",
      handedBackAt: at(10),
    });
    // An older turn's answer, arriving late, never takes back the newer one's,
    // and a retried ack records nothing more.
    expect(await refused(handedBack.model, record("turn-1", "hand-back-1"))).toBe(true);
    expect(await refused(handedBack.model, record("turn-2", "hand-back-2-again"))).toBe(true);
    // The answer goes back before the turn's checkpoint ends it, so an ack
    // that lands while the turn still reads as running is recorded too.
    const finishing = readModel([thread(CHILD, { latestTurn: latestTurn("turn-3", "running") })]);
    expect(
      threadIn((await run(finishing, record("turn-3", "hand-back-3"))).model, CHILD),
    ).toMatchObject({ handedBackTurnId: "turn-3" });
  });

  it("takes a Wrap up from the parent's computer as a visit, and never over a newer word", async () => {
    const wrap = (state: "done" | "active", seconds: number, commandId: string) => ({
      type: "thread.done-override.set" as const,
      commandId: CommandId.make(commandId),
      threadId: CHILD,
      state,
      at: at(seconds),
      fromLinkedComputer: true,
    });
    const quiet = readModel([thread(CHILD, { latestTurn: latestTurn("turn-2", "completed") })]);
    const wrapped = await run(quiet, wrap("done", 20, "linked-wrap"));
    expect(threadIn(wrapped.model, CHILD)).toMatchObject({
      doneOverride: { state: "done", at: at(20) },
      lastSeenAt: at(20),
    });
    // Reopened here later: an older word from there changes nothing.
    const reopened = await run(wrapped.model, {
      type: "thread.done-override.set",
      commandId: CommandId.make("reopen-here"),
      threadId: CHILD,
      state: "active",
      at: at(30),
    });
    expect((await run(reopened.model, wrap("done", 25, "late-linked-wrap"))).events).toEqual([]);
  });
});

describe("decider: a parent's agent wraps up its thread (thread_wrap)", () => {
  const finished = {
    turnId: TurnId.make("child-turn"),
    state: "completed" as const,
    requestedAt: at(1),
    startedAt: at(1),
    completedAt: at(5),
    assistantMessageId: null,
  };
  const family = (child: Partial<OrchestrationThread> = {}) =>
    readModel([
      thread(PARENT),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        latestTurn: finished,
        ...child,
      }),
    ]);
  const wrap = (byParentAgent: ThreadId) => ({
    type: "thread.done-override.set" as const,
    commandId: CommandId.make(`agent-wrap:${byParentAgent}`),
    threadId: CHILD,
    state: "done" as const,
    at: at(20),
    byParentAgent,
  });

  it("wraps a finished child up as seen, and refuses another thread's or a working one", async () => {
    const wrapped = await run(family(), wrap(PARENT));
    // Seen in the same step, so its unread answer doesn't keep it in view.
    expect(threadIn(wrapped.model, CHILD)).toMatchObject({
      doneOverride: { state: "done", at: at(20) },
      lastSeenAt: at(20),
    });
    expect(await refused(family(), wrap(ThreadId.make("stranger")))).toBe(true);
    expect(await refused(family({ attachedToParent: false }), wrap(PARENT))).toBe(true);
    expect(
      await refused(
        family({ latestTurn: { ...finished, state: "running", completedAt: null } }),
        wrap(PARENT),
      ),
    ).toBe(true);
  });

  it("leaves a child the user has been writing to for the user to wrap up", async () => {
    const question = {
      id: MessageId.make("user-question"),
      role: "user" as const,
      text: "Why did you pick that name?",
      composer: "typed" as const,
      turnId: TurnId.make("child-turn"),
      streaming: false,
      createdAt: at(4),
      updatedAt: at(4),
    };
    const asked = family({ handedBackAt: at(3), messages: [question] });
    expect(await refused(asked, wrap(PARENT))).toBe(true);
    // Before its answer went back, it was the parent's work.
    expect(await refused(family({ handedBackAt: at(5), messages: [question] }), wrap(PARENT))).toBe(
      false,
    );
  });
});

describe("decider for a link's thread its asker took back (Part 3f, (g))", () => {
  const origin = {
    linkDeviceId: "device-windows",
    environmentId: EnvironmentId.make("env-windows"),
    environmentPinned: true,
    environmentLabel: "Windows PC",
    threadId: ThreadId.make("windows-parent"),
    threadTitle: "Ship the 0.6 release",
  };
  const running = {
    turnId: TurnId.make("user-turn"),
    state: "running" as const,
    requestedAt: at(1),
    startedAt: at(1),
    completedAt: null,
    assistantMessageId: null,
  };
  const session = {
    threadId: CHILD,
    status: "running" as const,
    providerName: "codex",
    runtimeMode: "auto" as const,
    activeTurnId: TurnId.make("user-turn"),
    lastError: null,
    updatedAt: at(1),
  };
  /** The same thread, still the link's, and taken back as a child here. */
  const stillTheLinks = readModel([
    thread(CHILD, { remoteOrigin: origin, latestTurn: running, session }),
  ]);
  const takenBack = readModel([
    thread(CHILD, {
      remoteOrigin: null,
      adoptedFromLink: { environmentId: origin.environmentId, label: "Windows PC", fenced: true },
      latestTurn: running,
      session,
    }),
  ]);
  const byLink = { byLink: "device-windows" };

  it("a stop, a Wrap up or an answer's record the link asked for is refused once it isn't the link's", async () => {
    const stop = {
      type: "thread.session.stop" as const,
      commandId: CommandId.make("link-stop"),
      threadId: CHILD,
      createdAt: at(10),
      ...byLink,
    };
    const wrap = {
      type: "thread.done-override.set" as const,
      commandId: CommandId.make("link-wrap"),
      threadId: CHILD,
      state: "done" as const,
      at: at(10),
      fromLinkedComputer: true,
      ...byLink,
    };
    const record = {
      type: "thread.remote-handed-back.record" as const,
      commandId: CommandId.make("link-record"),
      threadId: CHILD,
      turnId: TurnId.make("user-turn"),
      createdAt: at(10),
      ...byLink,
    };
    expect((await run(stillTheLinks, stop)).events.length).toBeGreaterThan(0);
    expect((await run(stillTheLinks, wrap)).events.length).toBeGreaterThan(0);
    expect(await refused(stillTheLinks, record)).toBe(false);

    expect(await refused(takenBack, stop)).toBe(true);
    expect(await refused(takenBack, wrap)).toBe(true);
    expect(await refused(takenBack, record)).toBe(true);
    // This computer's own stop still stops it.
    const { byLink: _, ...own } = stop;
    expect((await run(takenBack, own)).events.length).toBeGreaterThan(0);
  });

  it("a link's queued request is taken back, not run, once the thread isn't the link's", async () => {
    const messageId = MessageId.make("link-message");
    const queued = {
      messageId,
      text: "Add the security fixes too.",
      attachments: [],
      fromThread: {
        threadId: origin.threadId,
        requestId: ChildRequestId.make("send-1"),
        kind: "request" as const,
        environmentId: origin.environmentId,
      },
      runtimeMode: "auto" as const,
      interactionMode: "default" as const,
      createdAt: at(2),
    };
    const idle = { latestTurn: null, session: null, queuedFollowUps: [queued] };
    const sendQueued = {
      type: "thread.follow-up.send-queued" as const,
      commandId: CommandId.make("send-queued"),
      threadId: CHILD,
      messageId,
      createdAt: at(10),
    };
    const sent = await run(
      readModel([thread(CHILD, { remoteOrigin: origin, ...idle })]),
      sendQueued,
    );
    expect(sent.events.map((event) => event.type)).toContain("thread.turn-start-requested");
    const taken = await run(
      readModel([thread(CHILD, { remoteOrigin: null, ...idle })]),
      sendQueued,
    );
    expect(taken.events.map((event) => event.type)).toEqual(["thread.follow-up-unqueued"]);
    expect(taken.events[0]?.payload).toMatchObject({ reason: "cancelled" });
  });
});

describe("decider: a stop meant for one turn", () => {
  const turn = (turnId: string) => ({
    latestTurn: {
      turnId: TurnId.make(turnId),
      state: "running" as const,
      requestedAt: at(1),
      startedAt: at(1),
      completedAt: null,
      assistantMessageId: null,
    },
    session: {
      threadId: CHILD,
      status: "running" as const,
      providerName: "codex",
      runtimeMode: "auto" as const,
      activeTurnId: TurnId.make(turnId),
      lastError: null,
      updatedAt: at(1),
    },
  });
  const stop = (expectedTurnId: string | null) => ({
    type: "thread.session.stop" as const,
    commandId: CommandId.make(`stop-${expectedTurnId}`),
    threadId: CHILD,
    expectedTurnId: expectedTurnId === null ? null : TurnId.make(expectedTurnId),
    createdAt: at(10),
  });

  it("never ends the turn that began after it was decided", async () => {
    // The link's turn ended and the user's began before the stop landed.
    const usersTurn = readModel([thread(CHILD, turn("user-turn"))]);
    expect(await refused(usersTurn, stop("link-turn"))).toBe(true);
    expect(await refused(usersTurn, stop(null))).toBe(true);
    expect((await run(usersTurn, stop("user-turn"))).events.length).toBeGreaterThan(0);
  });
});

describe("decider child reports", () => {
  /** A child whose answer went back, idle, with the parent's answer queued. */
  async function answeredFamily() {
    const delivered = await run(await familyWithRunningChild(), settleAnswered());
    return {
      ...delivered.model,
      threads: delivered.model.threads.map((entry) =>
        entry.id === CHILD
          ? {
              ...entry,
              session: session(CHILD, { status: "ready", activeTurnId: null }),
              latestTurn: {
                turnId: TurnId.make("child-turn-1"),
                state: "completed" as const,
                requestedAt: at(3),
                startedAt: at(3),
                completedAt: at(9),
                assistantMessageId: null,
              },
            }
          : entry.id === PARENT
            ? { ...entry, queuedFollowUps: [] }
            : entry,
      ),
    };
  }

  const turnStart = (
    id: string,
    extra: Partial<Extract<OrchestrationCommand, { type: "thread.turn.start" }>> = {},
  ): Extract<OrchestrationCommand, { type: "thread.turn.start" }> => ({
    type: "thread.turn.start",
    commandId: CommandId.make(`turn-${id}`),
    threadId: CHILD,
    message: { messageId: MessageId.make(id), role: "user", text: "Go on.", attachments: [] },
    runtimeMode: "auto-accept-edits",
    interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    createdAt: at(20),
    ...extra,
  });

  const owesOf = (events: ReadonlyArray<Planned>) =>
    (events as ReadonlyArray<OrchestrationEvent>).flatMap((event) =>
      event.type === "thread.turn-start-requested" ? [event.payload.owesReport ?? null] : [],
    );

  const providerTurn = (
    turnId: string,
    createdAt = at(30),
  ): Extract<OrchestrationCommand, { type: "thread.session.set" }> => ({
    type: "thread.session.set",
    commandId: CommandId.make(`session-${turnId}`),
    threadId: CHILD,
    session: session(CHILD, { activeTurnId: TurnId.make(turnId), updatedAt: createdAt }),
    turnStartedBy: { provider: true },
    createdAt,
  });

  const settleReport = (
    owed: { readonly turnId: TurnId } | { readonly messageId: MessageId },
    turnId: string,
    text: string | undefined = "Found two more bugs; fixed.",
    createdAt = at(40),
  ): Extract<OrchestrationCommand, { type: "thread.child-report.settle" }> => ({
    type: "thread.child-report.settle",
    commandId: CommandId.make(`report-${turnId}`),
    threadId: CHILD,
    owed,
    turnId: TurnId.make(turnId),
    ...(text !== undefined ? { text } : {}),
    createdAt,
  });

  it("owes a report only for turns nobody else answers for (rule 2)", async () => {
    const family = await answeredFamily();
    const owes = async (command: OrchestrationCommand) =>
      owesOf((await run(family, command)).events)[0];
    const stamps = { deliveryEpoch: 0, attachmentEpoch: 0 };
    // The parent's request answers it, and owes nothing more.
    expect(threadIn(family, CHILD).childRequests.owedReports).toBeUndefined();
    // A person's message is theirs.
    expect(await owes(turnStart("typed", { composer: "typed" }))).toBeNull();
    expect(await owes(turnStart("phone", { sentFrom: { kind: "phone" } as never }))).toBeNull();
    // A scheduled run, an automatic fix, a report from its own thread: it reports.
    expect(await owes(turnStart("scheduled", { scheduledTaskId: "task-1" as never }))).toEqual(
      stamps,
    );
    expect(await owes(turnStart("automatic"))).toEqual(stamps);
    expect(
      await owes(
        turnStart("report", {
          fromThread: {
            threadId: ThreadId.make("grandchild"),
            requestId: ChildRequestId.make("g"),
            kind: "report",
          },
        }),
      ),
    ).toEqual(stamps);
    // A continue is judged by the turn it continues.
    const afterTyped = await run(family, turnStart("typed-2", { composer: "typed" }));
    const idleAgain = {
      ...afterTyped.model,
      threads: afterTyped.model.threads.map((entry) =>
        entry.id === CHILD
          ? { ...entry, session: session(CHILD, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    };
    const restart = turnStart("restart", { trigger: "serverRestart", createdAt: at(25) });
    expect(owesOf((await run(idleAgain, restart)).events)[0]).toBeNull();
    const afterAutomatic = await run(family, turnStart("automatic-2"));
    const idleAfterAutomatic = {
      ...afterAutomatic.model,
      threads: afterAutomatic.model.threads.map((entry) =>
        entry.id === CHILD
          ? { ...entry, session: session(CHILD, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    };
    expect(owesOf((await run(idleAfterAutomatic, restart)).events)[0]).toEqual(stamps);
    // A thread with no parent owes nobody.
    const top = readModel([
      thread(PARENT, { session: session(PARENT, { status: "ready", activeTurnId: null }) }),
    ]);
    expect(
      owesOf((await run(top, { ...turnStart("top"), threadId: PARENT })).events)[0],
    ).toBeNull();
  });

  it("moves the parent's request and the report owed onto the turn that continues after a restart", async () => {
    const answering = TurnId.make("child-turn-1");
    const restart = (
      id: string,
      cut: { readonly turnId: TurnId; readonly turnMessageId: MessageId | null },
      extra: { readonly turnMessageAssumed?: true } = {},
    ): Extract<OrchestrationCommand, { type: "thread.restart.continue" }> => ({
      type: "thread.restart.continue",
      commandId: CommandId.make(`restart-${id}`),
      threadId: CHILD,
      ...cut,
      ...extra,
      participantId: null,
      waitingOnUser: false,
      continueAfterRestart: true,
      messageId: MessageId.make(id),
      activityId: EventId.make(`note-${id}`),
      createdAt: at(60),
    });
    const cutOff = (current: OrchestrationReadModel): OrchestrationReadModel => ({
      ...current,
      threads: current.threads.map((entry) =>
        entry.id === CHILD
          ? {
              ...entry,
              session: session(CHILD, { status: "interrupted", activeTurnId: null }),
              latestTurn: null,
            }
          : entry,
      ),
    });
    const requestOf = (current: OrchestrationReadModel) =>
      threadIn(current, PARENT).childRequests.open[0];

    const working = await run(await familyWithRunningChild(), {
      ...providerTurn("child-turn-1", at(5)),
      turnStartedBy: { messageId: CHILD_MESSAGE, turnId: answering },
    });
    expect(requestOf(working.model)).toMatchObject({ answeringTurnId: answering });

    const cut = { turnId: answering, turnMessageId: CHILD_MESSAGE };
    const continued = await run(cutOff(working.model), restart("continue-1", cut));
    // The request goes on under the new turn, so nothing else is reported.
    expect(requestOf(continued.model)).toMatchObject({
      status: "running",
      childMessageId: "continue-1",
    });
    expect(requestOf(continued.model)?.answeringTurnId).toBeUndefined();
    expect(owesOf(continued.events)).toEqual([null]);
    expect(threadIn(continued.model, CHILD).messages.at(-1)).toMatchObject({
      id: "continue-1",
      trigger: "serverRestart",
    });

    // The turn running may have been one the provider began by itself, so a
    // start that was only still pending never stands for the request.
    const assumed = await run(
      cutOff(working.model),
      restart(
        "continue-assumed",
        { turnId: TurnId.make("check-back"), turnMessageId: CHILD_MESSAGE },
        { turnMessageAssumed: true },
      ),
    );
    expect(assumed.events.map((event) => event.type)).toEqual(["thread.activity-appended"]);

    // A child's own thread reported to it: the report its cut turn owed its
    // parent is owed by the continue, once.
    const woken = await run(
      await answeredFamily(),
      turnStart("woken", {
        fromThread: {
          threadId: ThreadId.make("grandchild"),
          requestId: ChildRequestId.make("g"),
          kind: "report",
        },
      }),
    );
    const reporting = TurnId.make("child-turn-2");
    const wokenRunning = await run(woken.model, {
      ...providerTurn("child-turn-2"),
      turnStartedBy: { messageId: MessageId.make("woken"), turnId: reporting },
    });
    const resumed = await run(
      cutOff(wokenRunning.model),
      restart("continue-2", { turnId: reporting, turnMessageId: MessageId.make("woken") }),
    );
    expect(threadIn(resumed.model, CHILD).childRequests.owedReports).toMatchObject([
      { messageId: "continue-2" },
    ]);
  });

  it("delivers a report into the parent once, for the agent that started the child", async () => {
    const family = await answeredFamily();
    const checkBack = await run(family, providerTurn("child-turn-2"));
    const owed = threadIn(checkBack.model, CHILD).childRequests.owedReports;
    expect(owed).toEqual([
      {
        turnId: TurnId.make("child-turn-2"),
        deliveryEpoch: 0,
        attachmentEpoch: 0,
        createdAt: at(30),
      },
    ]);
    const settled = await run(
      checkBack.model,
      settleReport({ turnId: TurnId.make("child-turn-2") }, "child-turn-2"),
    );
    const parent = threadIn(settled.model, PARENT);
    const report = parent.messages.at(-1);
    expect(report).toMatchObject({
      role: "user",
      text: "Found two more bugs; fixed.",
      fromThread: { threadId: CHILD, kind: "report", followUp: true },
    });
    expect(parent.queuedFollowUps?.map((queued) => queued.messageId)).toEqual([report?.id]);
    expect(threadIn(settled.model, CHILD)).toMatchObject({
      handedBackTurnId: TurnId.make("child-turn-2"),
    });
    expect(threadIn(settled.model, CHILD).childRequests.owedReports).toBeUndefined();
    // Settled once: a second settle of the same turn is refused.
    expect(
      await refused(
        settled.model,
        settleReport({ turnId: TurnId.make("child-turn-2") }, "child-turn-2"),
      ),
    ).toBe(true);
  });

  it("drops a report while the parent is wrapped up or held, and delivers again once it is reopened", async () => {
    const family = await answeredFamily();
    const owing = (await run(family, providerTurn("child-turn-2"))).model;
    const wrapped = (
      await run(owing, {
        type: "thread.done-override.set",
        commandId: CommandId.make("wrap"),
        threadId: PARENT,
        state: "done",
        at: at(35),
      })
    ).model;
    const dropped = await run(
      wrapped,
      settleReport({ turnId: TurnId.make("child-turn-2") }, "child-turn-2"),
    );
    expect(dropped.events.map((event) => event.type)).toEqual(["thread.child-report-dropped"]);
    expect(threadIn(dropped.model, CHILD).childRequests.owedReports).toBeUndefined();

    // A later quiet check must not let a reporting child reopen the parent.
    const checkId = TurnId.make("quiet-check");
    const afterCheck = {
      ...dropped.model,
      threads: dropped.model.threads.map((entry) =>
        entry.id !== PARENT
          ? entry
          : {
              ...entry,
              latestTurn: {
                turnId: checkId,
                state: "completed" as const,
                requestedAt: at(36),
                startedAt: at(36),
                completedAt: at(37),
                assistantMessageId: null,
              },
              scheduledAttention: {
                messageId: MessageId.make("watch"),
                turnId: checkId,
                previousTurnId: entry.latestTurn?.turnId ?? null,
                previousCompletedAt: entry.latestTurn?.completedAt ?? null,
                previousStartedAt: entry.latestTurn?.startedAt ?? null,
                previousUserMessageAt: null,
                previousActivityAt: at(25),
                previousFailedAt: null,
                quiet: true,
              },
            },
      ),
    };
    // A new report carries the current delivery epoch, unlike the cancelled one above.
    const stillWrapped = await run(
      (await run(afterCheck, providerTurn("later-report", at(38)))).model,
      settleReport({ turnId: TurnId.make("later-report") }, "later-report", undefined, at(39)),
    );
    expect(stillWrapped.events.map((event) => event.type)).toEqual(["thread.child-report-dropped"]);

    // A report during capture is real activity. A check that might still finish
    // visibly cannot discard that report on behalf of a future quiet outcome.
    const checking = {
      ...afterCheck,
      threads: afterCheck.threads.map((entry) =>
        entry.id === PARENT && entry.scheduledAttention && entry.latestTurn
          ? {
              ...entry,
              scheduledAttention: { ...entry.scheduledAttention, quiet: false },
              latestTurn: { ...entry.latestTurn, state: "running" as const, completedAt: null },
            }
          : entry,
      ),
    };
    const during = await run(
      (await run(checking, providerTurn("later-report", at(38)))).model,
      settleReport({ turnId: TurnId.make("later-report") }, "later-report", undefined, at(39)),
    );
    expect(during.events.map((event) => event.type)).toContain("thread.follow-up-queued");

    const reopened = (
      await run(dropped.model, {
        type: "thread.done-override.set",
        commandId: CommandId.make("reopen"),
        threadId: PARENT,
        state: "active",
        at: at(45),
      })
    ).model;
    const next = (await run(reopened, providerTurn("child-turn-3", at(50)))).model;
    const delivered = await run(
      next,
      settleReport({ turnId: TurnId.make("child-turn-3") }, "child-turn-3", undefined, at(55)),
    );
    expect(delivered.events.map((event) => event.type)).toContain("thread.message-sent");

    const held = {
      ...next,
      threads: next.threads.map((entry) =>
        entry.id === PARENT
          ? { ...entry, agentRequests: { ...entry.agentRequests, hold: true } }
          : entry,
      ),
    };
    const heldOut = await run(
      held,
      settleReport({ turnId: TurnId.make("child-turn-3") }, "child-turn-3", undefined, at(55)),
    );
    expect(heldOut.events.map((event) => event.type)).toEqual(["thread.child-report-dropped"]);
  });

  it("forgets what a child owed once it is separated", async () => {
    const owing = (await run(await answeredFamily(), providerTurn("child-turn-2"))).model;
    const separated = await run(owing, {
      type: "thread.parent-attachment.set",
      commandId: CommandId.make("separate"),
      threadId: CHILD,
      attached: false,
      createdAt: at(35),
    });
    expect(threadIn(separated.model, CHILD).childRequests.owedReports).toBeUndefined();
  });

  describe("a parent's message steered into the running turn", () => {
    const SENT = ChildRequestId.make("send-1");
    const SENT_MESSAGE = MessageId.make("send-message");
    const send = (
      extra: Partial<Extract<OrchestrationCommand, { type: "thread.child.send" }>> = {},
    ): OrchestrationCommand => ({
      type: "thread.child.send",
      commandId: CommandId.make("send"),
      threadId: PARENT,
      requestId: SENT,
      from: PRIMARY,
      callerTurnId: CALLER_TURN,
      childThreadId: CHILD,
      childMessageId: SENT_MESSAGE,
      text: "Stop, wrong approach. Use the merged PRs only.",
      steer: true,
      createdAt: at(31),
      ...extra,
    });
    const recordSteer = (turnId: string): OrchestrationCommand => ({
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("record-steer"),
      threadId: CHILD,
      messageId: SENT_MESSAGE,
      steeredTurnId: TurnId.make(turnId),
      createdAt: at(32),
    });
    const patchThread = (
      current: OrchestrationReadModel,
      id: ThreadId,
      patch: (entry: OrchestrationThread) => Partial<OrchestrationThread>,
    ): OrchestrationReadModel => ({
      ...current,
      threads: current.threads.map((entry) =>
        entry.id === id ? { ...entry, ...patch(entry) } : entry,
      ),
    });
    /** The child works on the parent's first request in `child-turn-1`. */
    const answering = async () =>
      (
        await run(await familyWithRunningChild(), {
          ...providerTurn("child-turn-1", at(5)),
          turnStartedBy: { messageId: CHILD_MESSAGE, turnId: TurnId.make("child-turn-1") },
        })
      ).model;

    it("joins a turn that already answers the parent, so one reply covers both", async () => {
      const sent = await run(await answering(), send());
      expect(threadIn(sent.model, CHILD).queuedFollowUps).toMatchObject([
        { messageId: SENT_MESSAGE, steer: true, steerTurnId: "child-turn-1" },
      ]);
      const steered = await run(sent.model, recordSteer("child-turn-1"));
      expect(steered.events.map((event) => event.type)).toEqual([
        "thread.follow-up-unqueued",
        "thread.message-sent",
        "thread.child-request-settled",
      ]);
      expect(threadIn(steered.model, CHILD).queuedFollowUps).toEqual([]);
      expect(
        threadIn(steered.model, CHILD).messages.find((message) => message.id === SENT_MESSAGE),
      ).toMatchObject({ turnId: "child-turn-1", fromThread: { requestId: SENT } });
      const parent = threadIn(steered.model, PARENT);
      expect(parent.childRequests.open.map((request) => request.requestId)).toEqual([REQUEST]);
      expect(parent.childRequests.pendingNotes).toEqual([]);

      const answered = await run(steered.model, settleAnswered(at(40)));
      expect(threadIn(answered.model, PARENT).childRequests.open).toEqual([]);
      expect(
        threadIn(answered.model, PARENT).queuedFollowUps?.map((queued) => queued.messageId),
      ).toEqual([childReportMessageId(REQUEST)]);
    });

    it("makes a turn nobody asked for answer it, in place of the report that turn owed", async () => {
      const working = await run(await answeredFamily(), providerTurn("child-turn-2"));
      expect(threadIn(working.model, CHILD).childRequests.owedReports).toHaveLength(1);
      const sent = await run(working.model, send());
      const steered = await run(sent.model, recordSteer("child-turn-2"));
      expect(threadIn(steered.model, PARENT).childRequests.open).toMatchObject([
        { requestId: SENT, status: "running", answeringTurnId: "child-turn-2" },
      ]);
      expect(threadIn(steered.model, CHILD).childRequests.owedReports).toBeUndefined();

      // No message started that turn, and its reply still goes back as the answer.
      expect(
        childDeliveryForEndedTurn({
          owned: threadIn(steered.model, PARENT).childRequests.open,
          child: threadIn(steered.model, CHILD),
          end: { turnId: TurnId.make("child-turn-2"), outcome: "completed" },
          pendingMessageId: null,
          awaitedBackgroundTaskCount: 0,
        }),
      ).toMatchObject({
        type: "thread.child-request.settle",
        requestId: SENT,
        outcome: "answered",
      });
    });

    it("stays queued when the running turn may not take it", async () => {
      const sent = (await run(await answering(), send())).model;
      const steers = async (current: OrchestrationReadModel, turnId = "child-turn-1") =>
        !(await refused(current, recordSteer(turnId)));
      expect(await steers(sent)).toBe(true);
      // The turn ended, and another one runs.
      expect(await steers(sent, "child-turn-0")).toBe(false);
      // The user gave the child more access than the parent has, for this turn or from now on.
      expect(
        await steers(
          patchThread(sent, CHILD, (entry) => ({
            session: { ...entry.session!, runtimeMode: "full-access" },
          })),
        ),
      ).toBe(false);
      expect(await steers(patchThread(sent, CHILD, () => ({ runtimeMode: "full-access" })))).toBe(
        false,
      );
      // A lead's pass that may start no threads.
      expect(
        await steers(
          patchThread(sent, CHILD, (entry) => ({
            queuedFollowUps: (entry.queuedFollowUps ?? []).map((queued) => ({
              ...queued,
              passBlocked: true as const,
            })),
          })),
        ),
      ).toBe(false);
      // The first request's own turn is still on its way: this one won't answer it.
      expect(
        await steers(
          patchThread(sent, PARENT, (entry) => ({
            childRequests: {
              ...entry.childRequests,
              open: entry.childRequests.open.map(
                ({ answeringTurnId: _turn, ...request }) => request,
              ),
            },
          })),
        ),
      ).toBe(false);
      // The turn answers another agent of the parent's room, which gets its reply.
      expect(
        await steers(
          patchThread(sent, PARENT, (entry) => ({
            childRequests: {
              ...entry.childRequests,
              open: entry.childRequests.open.map((request) =>
                request.requestId === REQUEST
                  ? { ...request, from: { participantId: ThreadParticipantId.make("agent-astra") } }
                  : request,
              ),
            },
          })),
        ),
      ).toBe(false);
      // The parent's Stop took the request back.
      expect(
        await steers(
          patchThread(sent, PARENT, (entry) => ({
            childRequests: { ...entry.childRequests, open: [] },
          })),
        ),
      ).toBe(false);
    });

    it("takes the user's Steer now for one that waits, and refuses where the turn may not take it", async () => {
      const waiting = (await run(await answering(), send({ steer: undefined }))).model;
      expect(threadIn(waiting, CHILD).queuedFollowUps?.[0]?.steer).toBeUndefined();
      const steerNow: OrchestrationCommand = {
        type: "thread.follow-up.send-now",
        commandId: CommandId.make("steer-now"),
        threadId: CHILD,
        messageId: SENT_MESSAGE,
        createdAt: at(32),
      };
      const marked = await run(waiting, steerNow);
      expect(threadIn(marked.model, CHILD).queuedFollowUps).toMatchObject([
        { messageId: SENT_MESSAGE, steer: true, fromThread: { requestId: SENT } },
      ]);
      expect(
        await refused(
          patchThread(waiting, CHILD, (entry) => ({
            session: { ...entry.session!, runtimeMode: "full-access" },
          })),
          steerNow,
        ),
      ).toBe(true);
    });
  });

  it("settles a request waiting on background work when a turn the provider started begins (sequence 5)", async () => {
    const family = await familyWithRunningChild();
    const waiting = {
      ...family,
      threads: family.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              childRequests: {
                ...entry.childRequests,
                open: entry.childRequests.open.map((request) => ({
                  ...request,
                  status: "awaiting_background" as const,
                  candidateTurnId: TurnId.make("child-turn-1"),
                })),
              },
            }
          : entry.id === CHILD
            ? {
                ...entry,
                session: session(CHILD, { status: "ready", activeTurnId: null }),
                messages: [
                  ...entry.messages,
                  {
                    id: MessageId.make("answer-so-far"),
                    role: "assistant" as const,
                    text: "Changelog drafted; tests still running.",
                    turnId: TurnId.make("child-turn-1"),
                    streaming: false,
                    createdAt: at(8),
                    updatedAt: at(8),
                  },
                ],
              }
            : entry,
      ),
    };
    const goalTurn = await run(waiting, providerTurn("goal-turn"));
    const parent = threadIn(goalTurn.model, PARENT);
    expect(parent.childRequests.open).toEqual([]);
    expect(parent.messages.at(-1)).toMatchObject({
      text: "Changelog drafted; tests still running.",
      fromThread: { kind: "report", requestId: REQUEST },
    });
    expect(threadIn(goalTurn.model, CHILD).childRequests.owedReports).toEqual([
      { turnId: TurnId.make("goal-turn"), deliveryEpoch: 0, attachmentEpoch: 0, createdAt: at(30) },
    ]);
  });

  it("never settles a starting turn's own report, whichever writer marks it running first (finding 1)", async () => {
    // A scheduled run's message owes a report; the reactor marks its turn
    // running before ingestion does.
    const family = await answeredFamily();
    const asked = await run(family, turnStart("scheduled", { scheduledTaskId: "task-1" as never }));
    const accepted = await run(asked.model, {
      type: "thread.session.set",
      commandId: CommandId.make("session-accepted"),
      threadId: CHILD,
      session: session(CHILD, { activeTurnId: TurnId.make("child-turn-2"), updatedAt: at(21) }),
      turnStartedBy: { messageId: MessageId.make("scheduled") },
      createdAt: at(21),
    });
    expect(accepted.events.map((event) => event.type)).toEqual(["thread.session-set"]);
    // The turn claims it: from here on the entry is known by the turn.
    expect(threadIn(accepted.model, CHILD).childRequests.owedReports).toEqual([
      expect.objectContaining({ turnId: TurnId.make("child-turn-2") }),
    ]);
  });

  /** A follow-up report delivered into the parent, then taken off its queue to start its turn. */
  async function reportStarting() {
    const owing = (await run(await answeredFamily(), providerTurn("child-turn-2"))).model;
    const delivered = await run(
      owing,
      settleReport({ turnId: TurnId.make("child-turn-2") }, "child-turn-2"),
    );
    const report = threadIn(delivered.model, PARENT).queuedFollowUps?.[0];
    if (report === undefined) throw new Error("no report queued");
    const sent = await run(delivered.model, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("send-report"),
      threadId: PARENT,
      messageId: report.messageId,
      createdAt: at(41),
    });
    return { model: sent.model, report };
  }

  const takeBack = (messageId: MessageId) => ({
    type: "thread.turn-start.take-back" as const,
    commandId: CommandId.make("take-back"),
    threadId: PARENT,
    messageId,
    createdAt: at(50),
  });

  it("puts a report whose start died back at the front, ahead of a newer agent message (finding 3)", async () => {
    const { model: starting, report } = await reportStarting();
    // Another agent's message arrived meanwhile.
    const newer = {
      ...starting,
      threads: starting.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              session: session(PARENT, { status: "interrupted", activeTurnId: null }),
              queuedFollowUps: [
                {
                  messageId: MessageId.make("newer-report"),
                  text: "later",
                  attachments: [],
                  fromThread: {
                    threadId: CHILD,
                    requestId: ChildRequestId.make("newer"),
                    kind: "report" as const,
                  },
                  runtimeMode: "auto-accept-edits" as const,
                  interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
                  createdAt: at(45),
                },
              ],
            }
          : entry,
      ),
    };
    const taken = await run(newer, takeBack(report.messageId));
    expect(taken.events.map((event) => event.type)).toEqual(["thread.follow-up-queued"]);
    expect(threadIn(taken.model, PARENT).queuedFollowUps?.map((entry) => entry.messageId)).toEqual([
      report.messageId,
      MessageId.make("newer-report"),
    ]);
  });

  it("marks a report not run when Stop came after it left the queue, and starts nothing (finding 4)", async () => {
    const { model: starting, report } = await reportStarting();
    const stopped = await run(starting, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-after-dequeue"),
      threadId: PARENT,
      createdAt: at(45),
    });
    const taken = await run(stopped.model, takeBack(report.messageId));
    expect(taken.events.map((event) => event.type)).toEqual(["thread.continue-at-reset-skipped"]);
    const parent = threadIn(taken.model, PARENT);
    expect(parent.queuedFollowUps ?? []).toEqual([]);
    expect(parent.messages.find((message) => message.id === report.messageId)?.notSent).toBe(true);
    expect(parent.agentRequests.hold).toBe(true);
  });

  it("holds a stopped parent with a family, so a child's later report can't wake it (finding 4)", async () => {
    const family = await answeredFamily();
    const stopped = await run(family, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-parent"),
      threadId: PARENT,
      createdAt: at(15),
    });
    expect(threadIn(stopped.model, PARENT).agentRequests.hold).toBe(true);
    // A check-back after Stop records the new epoch; its report is dropped all the same.
    const owing = (await run(stopped.model, providerTurn("child-turn-2"))).model;
    const settled = await run(
      owing,
      settleReport({ turnId: TurnId.make("child-turn-2") }, "child-turn-2"),
    );
    expect(settled.events.map((event) => event.type)).toEqual(["thread.child-report-dropped"]);
  });

  it("a scheduled check leaves the stopped parent's hold on child reports intact", async () => {
    const stopped = await run(await answeredFamily(), {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-parent"),
      threadId: PARENT,
      createdAt: at(15),
    });

    const queued = await run(stopped.model, {
      type: "thread.follow-up.submit",
      commandId: CommandId.make("check-after-stop"),
      threadId: PARENT,
      turnId: CALLER_TURN,
      message: { messageId: MessageId.make("check"), role: "user", text: "Check", attachments: [] },
      delivery: "queue",
      scheduledTaskId: ScheduledTaskId.make("review"),
      createdAt: at(16),
    });

    expect(queued.events.map((event) => event.type)).toEqual(["thread.follow-up-queued"]);
    expect(threadIn(queued.model, PARENT).agentRequests.hold).toBe(true);
  });

  it("judges a continue by the message that started the turn, not one steered into it (finding 5)", async () => {
    const family = await answeredFamily();
    const typed = await run(family, turnStart("typed", { composer: "typed" }));
    // A room agent's reply was steered into the person's turn: it carries the turn's id.
    const withSteer = {
      ...typed.model,
      threads: typed.model.threads.map((entry) =>
        entry.id === CHILD
          ? {
              ...entry,
              session: session(CHILD, { status: "ready", activeTurnId: null }),
              messages: [
                ...entry.messages,
                {
                  id: MessageId.make("steered-reply"),
                  role: "user" as const,
                  text: "Reviewer: looks fine.",
                  fromAgent: { participantId: null },
                  requestKind: "reply" as const,
                  turnId: TurnId.make("child-turn-typed"),
                  streaming: false,
                  createdAt: at(21),
                  updatedAt: at(21),
                },
              ],
            }
          : entry,
      ),
    };
    const continued = await run(
      withSteer,
      turnStart("switch", { trigger: "accountSwitch", createdAt: at(30) }),
    );
    expect(owesOf(continued.events)[0]).toBeNull();
  });

  it("keeps the agent that started a child as its reports' recipient for good (finding 8)", async () => {
    const reviewer = "reviewer" as never;
    const family = await familyWithRunningChild();
    expect(threadIn(family, CHILD).childRequests.reportsTo).toEqual(PRIMARY);
    // The parent's history no longer shows who started it; a room agent's
    // report is the oldest one left.
    const rolled = {
      ...family,
      threads: family.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              participants: [
                {
                  id: reviewer,
                  handle: "Reviewer",
                  modelSelection: model,
                  joinedAt: now,
                  leftAt: null,
                } as never,
              ],
              messages: [
                {
                  id: MessageId.make("reviewer-report"),
                  role: "user" as const,
                  text: "done",
                  participantId: reviewer,
                  fromThread: {
                    threadId: CHILD,
                    requestId: ChildRequestId.make("r2"),
                    kind: "report" as const,
                  },
                  turnId: null,
                  streaming: false,
                  createdAt: at(5),
                  updatedAt: at(5),
                },
              ],
            }
          : entry,
      ),
    };
    expect(reportRecipient(threadIn(rolled, PARENT), threadIn(rolled, CHILD))).toBeNull();
    // A child from before it was kept goes to the thread's own agent, not to
    // whichever agent's report history still shows.
    const unkept = { ...threadIn(rolled, CHILD).childRequests, reportsTo: undefined };
    expect(
      reportRecipient(threadIn(rolled, PARENT), { childRequests: unkept as never }),
    ).toBeNull();
    // A kept room agent still in the room gets them.
    expect(
      reportRecipient(threadIn(rolled, PARENT), {
        childRequests: { ...unkept, reportsTo: { participantId: reviewer } } as never,
      }),
    ).toBe(reviewer);
  });

  it("knows each run of a message by its own turn: a resend reports once, for its own turn (finding 6)", async () => {
    const family = await answeredFamily();
    const named = (turn: string, createdAt: string) => ({
      type: "thread.session.set" as const,
      commandId: CommandId.make(`session-${turn}`),
      threadId: CHILD,
      session: session(CHILD, { activeTurnId: TurnId.make(turn), updatedAt: createdAt }),
      turnStartedBy: { messageId: MessageId.make("scheduled") },
      createdAt,
    });
    const idle = (model: OrchestrationReadModel) => ({
      ...model,
      threads: model.threads.map((entry) =>
        entry.id === CHILD
          ? { ...entry, session: session(CHILD, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    });
    // First run: its turn claims the message's entry and reports.
    const asked = await run(family, turnStart("scheduled", { scheduledTaskId: "task-1" as never }));
    const first = await run(asked.model, named("run-1", at(21)));
    const reported = await run(
      idle(first.model),
      settleReport({ turnId: TurnId.make("run-1") }, "run-1", "First run.", at(22)),
    );
    // A resend runs the same message: a new unclaimed entry, then its own turn.
    const resent = await run(reported.model, {
      type: "thread.turn.resend",
      commandId: CommandId.make("resend"),
      threadId: CHILD,
      messageId: MessageId.make("scheduled"),
      createdAt: at(23),
    });
    expect(threadIn(resent.model, CHILD).childRequests.owedReports).toEqual([
      expect.objectContaining({ messageId: MessageId.make("scheduled") }),
    ]);
    const second = await run(resent.model, named("run-2", at(24)));
    expect(threadIn(second.model, CHILD).childRequests.owedReports).toEqual([
      expect.objectContaining({ turnId: TurnId.make("run-2") }),
    ]);
    // The first run's turn has nothing left to settle; the second reports once.
    expect(
      await refused(second.model, settleReport({ turnId: TurnId.make("run-1") }, "run-1")),
    ).toBe(true);
    const done = await run(
      idle(second.model),
      settleReport({ turnId: TurnId.make("run-2") }, "run-2", "Second run.", at(25)),
    );
    const reports = threadIn(done.model, PARENT).messages.filter(
      (message) => message.fromThread?.followUp === true,
    );
    expect(reports.map((message) => message.text)).toEqual(["First run.", "Second run."]);
  });

  it("lets the writer that names a person's message undo a turn first taken for the provider's (round 3, finding 1)", async () => {
    const family = await answeredFamily();
    // The person's message is being prepared; ingestion sees the turn start
    // first and, the session no longer starting, takes it for the provider's.
    const asked = await run(family, turnStart("typed", { composer: "typed" }));
    const taken = await run(asked.model, providerTurn("child-turn-2"));
    expect(threadIn(taken.model, CHILD).childRequests.owedReports).toMatchObject([
      { turnId: TurnId.make("child-turn-2") },
    ]);
    // The send's acknowledgement names the message for the same turn.
    const named = await run(taken.model, {
      type: "thread.session.set",
      commandId: CommandId.make("session-named"),
      threadId: CHILD,
      session: session(CHILD, { activeTurnId: TurnId.make("child-turn-2"), updatedAt: at(31) }),
      turnStartedBy: { messageId: MessageId.make("typed") },
      createdAt: at(31),
    });
    expect(threadIn(named.model, CHILD).childRequests.owedReports).toBeUndefined();
    // A message that owes a report takes the turn's entry over instead.
    const scheduled = await run(
      family,
      turnStart("scheduled", { scheduledTaskId: "task-1" as never }),
    );
    const takenAgain = await run(scheduled.model, providerTurn("child-turn-3"));
    const namedAgain = await run(takenAgain.model, {
      type: "thread.session.set",
      commandId: CommandId.make("session-named-again"),
      threadId: CHILD,
      session: session(CHILD, { activeTurnId: TurnId.make("child-turn-3"), updatedAt: at(31) }),
      turnStartedBy: { messageId: MessageId.make("scheduled") },
      createdAt: at(31),
    });
    expect(threadIn(namedAgain.model, CHILD).childRequests.owedReports).toEqual([
      expect.objectContaining({ turnId: TurnId.make("child-turn-3") }),
    ]);
  });

  it("retries a report that was put back, never an earlier message of the user's (round 3, finding 2)", async () => {
    const { model: starting, report } = await reportStarting();
    const failed = {
      ...starting,
      threads: starting.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              messages: [
                {
                  id: MessageId.make("publish"),
                  role: "user" as const,
                  text: "Publish the release.",
                  composer: "typed" as const,
                  turnId: null,
                  streaming: false,
                  createdAt: at(1),
                  updatedAt: at(1),
                },
                ...entry.messages,
              ],
              session: session(PARENT, {
                status: "error",
                activeTurnId: null,
                lastError: "spawn failed",
              }),
            }
          : entry,
      ),
    };
    const putBack = await run(failed, takeBack(report.messageId));
    const retried = await run(putBack.model, {
      type: "thread.turn.retry",
      commandId: CommandId.make("retry"),
      threadId: PARENT,
      createdAt: at(60),
    });
    const started = (retried.events as ReadonlyArray<OrchestrationEvent>).find(
      (event) => event.type === "thread.turn-start-requested",
    );
    expect(started?.payload).toMatchObject({ messageId: report.messageId });
  });

  it("holds a parent the user stops from its session stop, but not one stopped with its family (round 3, finding 3)", async () => {
    const family = await answeredFamily();
    const stop = (cause?: "family") => ({
      type: "thread.session.stop" as const,
      commandId: CommandId.make(`session-stop-${cause ?? "user"}`),
      threadId: PARENT,
      ...(cause !== undefined ? { cause } : {}),
      createdAt: at(15),
    });
    expect(threadIn((await run(family, stop())).model, PARENT).agentRequests.hold).toBe(true);
    expect(threadIn((await run(family, stop("family"))).model, PARENT).agentRequests.hold).toBe(
      false,
    );
  });

  it("ends what an archived child owed, so restoring it brings no old report back (round 3, finding 8)", async () => {
    const owing = (await run(await answeredFamily(), providerTurn("child-turn-2"))).model;
    const archived = await run(owing, {
      type: "thread.archive",
      commandId: CommandId.make("archive-child"),
      threadId: CHILD,
    });
    expect(threadIn(archived.model, CHILD).childRequests.owedReports).toBeUndefined();
    expect(threadIn(archived.model, CHILD).parentAttachmentEpoch).toBe(1);
  });

  it("drops a continue's provisional report when its name says it continues a person's turn (round 4, finding 1)", async () => {
    const family = await answeredFamily();
    const typed = await run(family, turnStart("typed", { composer: "typed" }));
    const idle = {
      ...typed.model,
      threads: typed.model.threads.map((entry) =>
        entry.id === CHILD
          ? { ...entry, session: session(CHILD, { status: "ready", activeTurnId: null }) }
          : entry,
      ),
    };
    const continued = await run(
      idle,
      turnStart("switch", { trigger: "accountSwitch", createdAt: at(25) }),
    );
    // Recorded as the provider's at first, then named by the reactor.
    const provisional = await run(continued.model, providerTurn("continue-turn"));
    expect(threadIn(provisional.model, CHILD).childRequests.owedReports).toMatchObject([
      { turnId: TurnId.make("continue-turn") },
    ]);
    const named = await run(provisional.model, {
      type: "thread.session.set",
      commandId: CommandId.make("session-named-continue"),
      threadId: CHILD,
      session: session(CHILD, { activeTurnId: TurnId.make("continue-turn"), updatedAt: at(31) }),
      turnStartedBy: { messageId: MessageId.make("switch"), turnId: TurnId.make("continue-turn") },
      createdAt: at(31),
    });
    expect(threadIn(named.model, CHILD).childRequests.owedReports).toBeUndefined();
  });

  it("retries the message whose start failed last, not a report put back before it (round 4, finding 2)", async () => {
    const { model: starting, report } = await reportStarting();
    const failed = (model: OrchestrationReadModel) => ({
      ...model,
      threads: model.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              session: session(PARENT, {
                status: "error",
                activeTurnId: null,
                lastError: "spawn failed",
              }),
            }
          : entry,
      ),
    });
    // A fails to start and is put back.
    const putBack = await run(failed(starting), takeBack(report.messageId));
    // The user types B, and B fails while it is prepared.
    const typed = await run(failed(putBack.model), {
      type: "thread.turn.start",
      commandId: CommandId.make("turn-b"),
      threadId: PARENT,
      message: {
        messageId: MessageId.make("message-b"),
        role: "user",
        text: "Ship it.",
        attachments: [],
      },
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      composer: "typed",
      createdAt: at(70),
    });
    const retried = await run(failed(typed.model), {
      type: "thread.turn.retry",
      commandId: CommandId.make("retry-b"),
      threadId: PARENT,
      createdAt: at(80),
    });
    const started = (retried.events as ReadonlyArray<OrchestrationEvent>).find(
      (event) => event.type === "thread.turn-start-requested",
    );
    expect(started?.payload).toMatchObject({ messageId: MessageId.make("message-b") });
  });

  it("hands a leaving agent's queued follow-up report to the thread's own agent, and takes its answers off", async () => {
    const reviewer = "reviewer" as never;
    const queued = (id: string, followUp: boolean) => ({
      messageId: MessageId.make(id),
      text: "done",
      attachments: [],
      participantId: reviewer,
      fromThread: {
        threadId: CHILD,
        requestId: ChildRequestId.make(id),
        kind: "report" as const,
        ...(followUp ? { followUp: true as const } : {}),
      },
      runtimeMode: "auto-accept-edits" as const,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: at(5),
    });
    const room = readModel([
      thread(PARENT, {
        session: session(PARENT, { status: "ready", activeTurnId: null }),
        participants: [
          {
            id: reviewer,
            handle: "Reviewer",
            modelSelection: model,
            joinedAt: now,
            leftAt: null,
          } as never,
        ],
        queuedFollowUps: [
          queued("answer", false),
          queued("follow-up", true),
          { ...queued("newer", true), participantId: undefined },
        ],
      }),
    ]);
    const left = await run(room, {
      type: "thread.participant.remove",
      commandId: CommandId.make("leave"),
      threadId: PARENT,
      participantId: reviewer,
      createdAt: at(10),
    });
    // It keeps its place ahead of the newer message (rule 10).
    expect(threadIn(left.model, PARENT).queuedFollowUps?.map((entry) => entry.messageId)).toEqual([
      MessageId.make("follow-up"),
      MessageId.make("newer"),
    ]);
    expect(threadIn(left.model, PARENT).queuedFollowUps?.[0]?.participantId).toBeUndefined();
  });
});

describe("child thread access ceilings (stage 1 step 3)", () => {
  const run = async (model: OrchestrationReadModel, command: OrchestrationCommand) => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({ command, readModel: model }),
    );
    const events = Array.isArray(decided) ? decided : [decided];
    let next = model;
    for (const event of events) {
      next = await Effect.runPromise(
        projectEvent(next, {
          ...event,
          sequence: next.snapshotSequence + 1,
        } as OrchestrationEvent),
      );
    }
    return { events: events as ReadonlyArray<OrchestrationEvent>, model: next };
  };

  const threadIn = (model: OrchestrationReadModel, id: ThreadId) =>
    model.threads.find((entry) => entry.id === id)!;

  it("unqueues a parent's request and fails it when the child was widened before its turn starts", async () => {
    const start = readModel([
      thread(PARENT, {
        runtimeMode: "auto-accept-edits",
        session: session(PARENT, { status: "running", activeTurnId: CALLER_TURN }),
      }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        runtimeMode: "auto-accept-edits",
        session: session(CHILD, { status: "ready", activeTurnId: null }),
      }),
    ]);
    const requestId = ChildRequestId.make("req-wide");
    const messageId = MessageId.make("msg-wide");
    const sent = await run(start, {
      type: "thread.child.send",
      commandId: CommandId.make("send-wide"),
      threadId: PARENT,
      requestId,
      from: PRIMARY,
      callerTurnId: CALLER_TURN,
      childThreadId: CHILD,
      childMessageId: messageId,
      text: "Check the build.",
      createdAt: at(10),
    });
    expect(threadIn(sent.model, CHILD).queuedFollowUps?.[0]?.requestCeiling).toEqual({
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    });
    // The user widens the child before the queued request runs.
    const widened = await run(sent.model, {
      type: "thread.runtime-mode.set",
      commandId: CommandId.make("widen-child"),
      threadId: CHILD,
      runtimeMode: "full-access",
      createdAt: at(15),
    });
    const drained = await run(widened.model, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("drain-wide"),
      threadId: CHILD,
      messageId,
      createdAt: at(20),
    });
    expect(threadIn(drained.model, CHILD).queuedFollowUps ?? []).toHaveLength(0);
    expect(drained.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
      false,
    );
    // The parent's open request settles failed with the ceiling refusal.
    expect(threadIn(drained.model, PARENT).childRequests.open).toHaveLength(0);
    const settled = drained.events.find((event) => event.type === "thread.child-request-settled");
    expect(settled?.payload).toMatchObject({ requestId, outcome: "failed" });
  });

  it("refuses a usage-limit continue when the child was widened, and settles the held request failed", async () => {
    const requestId = ChildRequestId.make("req-limit");
    const requestMessageId = MessageId.make("msg-limit");
    const limitAt = at(20);
    const resetAt = at(30);
    const start = readModel([
      thread(PARENT, {
        runtimeMode: "auto-accept-edits",
        childRequests: {
          ...EMPTY_CHILD_REQUEST_STATE,
          open: [
            {
              requestId,
              batchId: ChildRequestBatchId.make("batch-limit"),
              kind: "send",
              from: PRIMARY,
              callerTurnId: CALLER_TURN,
              deliveryEpoch: 0,
              status: "running",
              childThreadId: CHILD,
              childMessageId: requestMessageId,
              requestCeiling: {
                runtimeMode: "auto-accept-edits",
                interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
              },
              createdAt: at(5),
            },
          ],
        },
      }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        runtimeMode: "full-access",
        messages: [
          {
            id: requestMessageId,
            role: "user",
            text: "Do the check.",
            fromThread: { threadId: PARENT, requestId, kind: "request" },
            requestCeiling: {
              runtimeMode: "auto-accept-edits",
              interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            },
            turnId: null,
            streaming: false,
            createdAt: at(5),
            updatedAt: at(5),
          },
        ],
        session: session(CHILD, {
          status: "error",
          activeTurnId: null,
          lastError: "Usage limit reached",
          lastErrorAt: limitAt,
          continueAtReset: { resetsAt: resetAt, at: resetAt },
        }),
      }),
    ]);
    const fired = await run(start, {
      type: "thread.continue-at-reset.fire",
      commandId: CommandId.make("fire-continue"),
      threadId: CHILD,
      messageId: MessageId.make("msg-continue"),
      lastErrorAt: limitAt,
      createdAt: at(35),
    });
    expect(threadIn(fired.model, CHILD).session?.continueAtReset ?? null).toBeNull();
    expect(fired.events.some((event) => event.type === "thread.turn-start-requested")).toBe(false);
    expect(threadIn(fired.model, PARENT).childRequests.open).toHaveLength(0);
    const settled = fired.events.find((event) => event.type === "thread.child-request-settled");
    expect(settled?.payload).toMatchObject({ requestId, outcome: "failed" });
  });

  it("holds an older linked computer's request (and pre-upgrade queued work) to launchedAccess (sequence 2)", async () => {
    const REMOTE_ENV = EnvironmentId.make("env-old");
    const REMOTE_PARENT = ThreadId.make("remote-parent");
    const remoteOrigin = {
      linkDeviceId: "dev-old",
      environmentId: REMOTE_ENV,
      environmentLabel: "Old Mac",
      threadId: REMOTE_PARENT,
      threadTitle: "Old parent",
      launchedAccess: {
        runtimeMode: "auto-accept-edits" as const,
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      },
    };
    const fromThread = {
      threadId: REMOTE_PARENT,
      requestId: ChildRequestId.make("req-remote-1"),
      kind: "request" as const,
      environmentId: REMOTE_ENV,
    };
    // 1) Widened child: no ceiling in -> gets launchedAccess -> turn refused.
    const widenedModel = readModel([
      thread(CHILD, {
        runtimeMode: "full-access",
        remoteOrigin,
        session: session(CHILD, { status: "ready", activeTurnId: null }),
      }),
    ]);
    const queuedWidened = await run(widenedModel, {
      type: "thread.remote-request.queue",
      commandId: CommandId.make("remote-q-wide"),
      threadId: CHILD,
      messageId: MessageId.make("remote-msg-wide"),
      text: "Check logs.",
      fromThread,
      createdAt: at(10),
    });
    expect(threadIn(queuedWidened.model, CHILD).queuedFollowUps?.[0]?.requestCeiling).toEqual(
      remoteOrigin.launchedAccess,
    );
    const triedWidened = await run(queuedWidened.model, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("remote-send-wide"),
      threadId: CHILD,
      messageId: MessageId.make("remote-msg-wide"),
      createdAt: at(15),
    });
    expect(triedWidened.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
      false,
    );
    expect(threadIn(triedWidened.model, CHILD).queuedFollowUps ?? []).toHaveLength(0);

    // 2) Unchanged child: runs as today.
    const unchangedModel = readModel([
      thread(CHILD, {
        runtimeMode: "auto-accept-edits",
        remoteOrigin,
        session: session(CHILD, { status: "ready", activeTurnId: null }),
      }),
    ]);
    const queuedUnchanged = await run(unchangedModel, {
      type: "thread.remote-request.queue",
      commandId: CommandId.make("remote-q-ok"),
      threadId: CHILD,
      messageId: MessageId.make("remote-msg-ok"),
      text: "Check logs.",
      fromThread,
      createdAt: at(10),
    });
    const triedUnchanged = await run(queuedUnchanged.model, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("remote-send-ok"),
      threadId: CHILD,
      messageId: MessageId.make("remote-msg-ok"),
      createdAt: at(15),
    });
    expect(
      triedUnchanged.events.some((event) => event.type === "thread.turn-start-requested"),
    ).toBe(true);

    // 3) Pre-upgrade queued entry (no requestCeiling on entry or message) on a widened child.
    const preUpgradeId = MessageId.make("remote-msg-legacy");
    const legacyModel = readModel([
      thread(CHILD, {
        runtimeMode: "full-access",
        remoteOrigin,
        session: session(CHILD, { status: "ready", activeTurnId: null }),
        messages: [
          {
            id: preUpgradeId,
            role: "user",
            text: "Legacy work.",
            fromThread,
            turnId: null,
            streaming: false,
            createdAt: at(5),
            updatedAt: at(5),
          },
        ],
        queuedFollowUps: [
          {
            messageId: preUpgradeId,
            text: "Legacy work.",
            attachments: [],
            fromThread,
            runtimeMode: "auto-accept-edits",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: at(5),
          },
        ],
      }),
    ]);
    const triedLegacy = await run(legacyModel, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("remote-send-legacy"),
      threadId: CHILD,
      messageId: preUpgradeId,
      createdAt: at(20),
    });
    expect(triedLegacy.events.some((event) => event.type === "thread.turn-start-requested")).toBe(
      false,
    );
    expect(threadIn(triedLegacy.model, CHILD).queuedFollowUps ?? []).toHaveLength(0);
  });

  it("propagates a pass block to a child's turn and lifts it on the parent's next unblocked request", async () => {
    const passCeiling = {
      runtimeMode: "auto-accept-edits" as const,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    };
    const start = readModel([
      thread(PARENT, {
        runtimeMode: "auto-accept-edits",
        session: session(PARENT, { status: "running", activeTurnId: CALLER_TURN }),
        childRequests: { ...EMPTY_CHILD_REQUEST_STATE, passCeiling },
      }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        runtimeMode: "auto-accept-edits",
        session: session(CHILD, { status: "ready", activeTurnId: null }),
      }),
    ]);
    const req1 = ChildRequestId.make("req-pass-1");
    const msg1 = MessageId.make("msg-pass-1");
    const sent = await run(start, {
      type: "thread.child.send",
      commandId: CommandId.make("send-pass-1"),
      threadId: PARENT,
      requestId: req1,
      from: PRIMARY,
      callerTurnId: CALLER_TURN,
      childThreadId: CHILD,
      childMessageId: msg1,
      text: "Handle passed work.",
      createdAt: at(10),
    });
    expect(threadIn(sent.model, CHILD).queuedFollowUps?.[0]?.passBlocked).toBe(true);
    const started = await run(sent.model, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("drain-pass-1"),
      threadId: CHILD,
      messageId: msg1,
      createdAt: at(15),
    });
    expect(threadIn(started.model, CHILD).childRequests.passCeiling).toEqual(passCeiling);

    // Parent's pass block lifts when user writes there; next request has no passBlocked -> lifts child's block.
    const parentCleared: OrchestrationReadModel = {
      ...started.model,
      threads: started.model.threads.map((entry) =>
        entry.id === PARENT
          ? {
              ...entry,
              childRequests: { ...EMPTY_CHILD_REQUEST_STATE, open: [] },
            }
          : entry.id === CHILD
            ? { ...entry, session: session(CHILD, { status: "ready", activeTurnId: null }) }
            : entry,
      ),
    };
    const req2 = ChildRequestId.make("req-pass-2");
    const msg2 = MessageId.make("msg-pass-2");
    const sent2 = await run(parentCleared, {
      type: "thread.child.send",
      commandId: CommandId.make("send-pass-2"),
      threadId: PARENT,
      requestId: req2,
      from: PRIMARY,
      callerTurnId: CALLER_TURN,
      childThreadId: CHILD,
      childMessageId: msg2,
      text: "Normal work now.",
      createdAt: at(25),
    });
    expect(threadIn(sent2.model, CHILD).queuedFollowUps?.[0]?.passBlocked).toBeUndefined();
    const started2 = await run(sent2.model, {
      type: "thread.follow-up.send-queued",
      commandId: CommandId.make("drain-pass-2"),
      threadId: CHILD,
      messageId: msg2,
      createdAt: at(30),
    });
    expect(threadIn(started2.model, CHILD).childRequests.passCeiling).toBeUndefined();
  });

  it("stops an idle child with a saved check-back, and revert unlocks once it is dormant (sequence 1)", async () => {
    const savedJob: OrchestrationCheckBack = {
      id: "saved-job-1",
      participantId: null,
      scheduledFor: "2026-10-05T10:00:00.000Z",
      exact: true,
      recurring: true,
      description: "Check deploy status",
      durable: true,
    };
    const start = readModel([
      thread(PARENT, {
        session: session(PARENT, { status: "ready", activeTurnId: null }),
      }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        session: session(CHILD, { status: "ready", activeTurnId: null }),
        checkBacks: [savedJob],
      }),
    ]);

    expect(childRevertRefusal(start, threadIn(start, PARENT))).toContain(
      "Finish or stop its threads first",
    );

    const stopped = await run(start, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-seq-1"),
      threadId: PARENT,
      createdAt: at(10),
    });
    expect(threadIn(stopped.model, PARENT).agentRequests.hold).toBe(true);
    expect(threadIn(stopped.model, CHILD).agentRequests.hold).toBe(false);
    expect(
      stopped.events.some(
        (event) =>
          event.type === "thread.session-stop-requested" && event.payload.threadId === CHILD,
      ),
    ).toBe(true);
    expect(
      stopped.events.some(
        (event) =>
          event.type === "thread.check-back-cancel-requested" && event.payload.threadId === CHILD,
      ),
    ).toBe(true);

    // Once the child's runtime exits and marks the saved job dormant, revert is allowed.
    const dormant = await run(stopped.model, {
      type: "thread.check-backs.set",
      commandId: CommandId.make("mark-dormant-seq-1"),
      threadId: CHILD,
      participantId: null,
      checkBacks: [{ ...savedJob, dormant: true }],
      createdAt: at(15),
    });
    expect(childRevertRefusal(dormant.model, threadIn(dormant.model, PARENT))).toBeNull();
  });

  it("stops flagged loose threads with their starter until a person writes in one (sequence 3)", async () => {
    const looseIds = [1, 2, 3, 4, 5].map((index) => ThreadId.make(`loose-${index}`));
    let model = readModel([
      thread(PARENT, { session: session(PARENT, { status: "ready", activeTurnId: null }) }),
    ]);
    for (const [index, looseId] of looseIds.entries()) {
      const created = await run(model, {
        type: "thread.create",
        commandId: CommandId.make(`create-loose-${index}`),
        threadId: looseId,
        projectId,
        title: `Loose ${index + 1}`,
        modelSelection: modelSelectionOf(threadIn(model, PARENT)),
        runtimeMode: "auto-accept-edits",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        branch: null,
        worktreePath: null,
        parentThreadId: PARENT,
        parentTurnId: CALLER_TURN,
        attachedToParent: false,
        stopsWithParent: true,
        createdAt: at(index + 1),
      });
      model = {
        ...created.model,
        threads: created.model.threads.map((entry) =>
          entry.id === looseId
            ? {
                ...entry,
                session: session(looseId, {
                  status: "running",
                  activeTurnId: TurnId.make(`loose-turn-${index}`),
                }),
              }
            : entry,
        ),
      };
      expect(threadIn(model, looseId).stopsWithParent).toBe(true);
    }

    // Stop on the parent reaches all 5 flagged loose threads.
    const firstStop = await run(model, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-all-loose"),
      threadId: PARENT,
      createdAt: at(20),
    });
    const stoppedFirst = new Set(
      firstStop.events
        .filter((event) => event.type === "thread.session-stop-requested")
        .map((event) => event.payload.threadId),
    );
    for (const looseId of looseIds) {
      expect(stoppedFirst.has(looseId)).toBe(true);
    }

    // A person writes in loose-1: its flag clears for good, so Stop leaves it alone.
    const claimed = await run(model, {
      type: "thread.turn.start",
      commandId: CommandId.make("person-claims-loose-1"),
      threadId: looseIds[0]!,
      message: {
        messageId: MessageId.make("msg-claim-loose-1"),
        role: "user",
        text: "I'll take this thread from here.",
        attachments: [],
      },
      composer: "typed",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      runtimeMode: "auto-accept-edits",
      createdAt: at(30),
    });
    expect(threadIn(claimed.model, looseIds[0]!).stopsWithParent).toBeUndefined();
    const secondStop = await run(claimed.model, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-remaining-loose"),
      threadId: PARENT,
      createdAt: at(35),
    });
    const stoppedSecond = new Set(
      secondStop.events
        .filter((event) => event.type === "thread.session-stop-requested")
        .map((event) => event.payload.threadId),
    );
    expect(stoppedSecond.has(looseIds[0]!)).toBe(false);
    for (const looseId of looseIds.slice(1)) {
      expect(stoppedSecond.has(looseId)).toBe(true);
    }
  });

  it("stops a 3-level subtree without putting new holds on children, keeps existing holds, and skips holds on cleanup", async () => {
    const GRANDCHILD = ThreadId.make("grandchild");
    const HELD_SIBLING = ThreadId.make("held-sibling");
    const start = readModel([
      thread(PARENT, {
        session: session(PARENT, { status: "running", activeTurnId: CALLER_TURN }),
      }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        session: session(CHILD, { status: "running", activeTurnId: TurnId.make("child-turn") }),
        // Even with an agent message queued, a family stop does not add a hold.
        queuedFollowUps: [
          {
            messageId: MessageId.make("queued-agent-msg"),
            text: "Queued from parent",
            attachments: [],
            runtimeMode: "auto-accept-edits",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            fromThread: {
              threadId: PARENT,
              requestId: ChildRequestId.make("req-queued"),
              kind: "request",
            },
            createdAt: at(2),
          },
          {
            messageId: MessageId.make("queued-check"),
            scheduledTaskId: ScheduledTaskId.make("review"),
            text: "Check the release",
            attachments: [],
            runtimeMode: "auto-accept-edits",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: at(3),
          },
        ],
      }),
      thread(GRANDCHILD, {
        parentThreadId: CHILD,
        attachedToParent: true,
        session: session(GRANDCHILD, {
          status: "running",
          activeTurnId: TurnId.make("grandchild-turn"),
        }),
      }),
      thread(HELD_SIBLING, {
        parentThreadId: PARENT,
        attachedToParent: true,
        agentRequests: { ...EMPTY_AGENT_REQUEST_STATE, hold: true, chainEpoch: 2 },
        session: session(HELD_SIBLING, {
          status: "running",
          activeTurnId: TurnId.make("held-turn"),
        }),
      }),
    ]);

    const stopped = await run(start, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-3-levels"),
      threadId: PARENT,
      createdAt: at(10),
    });
    const stoppedIds = new Set(
      stopped.events
        .filter((event) => event.type === "thread.session-stop-requested")
        .map((event) => event.payload.threadId),
    );
    expect(stoppedIds.has(CHILD)).toBe(true);
    expect(stoppedIds.has(GRANDCHILD)).toBe(true);
    expect(stoppedIds.has(HELD_SIBLING)).toBe(true);
    expect(threadIn(stopped.model, CHILD).queuedFollowUps).toEqual([]);
    expect(threadIn(stopped.model, PARENT).agentRequests.hold).toBe(true);
    expect(threadIn(stopped.model, CHILD).agentRequests.hold).toBe(false);
    expect(threadIn(stopped.model, GRANDCHILD).agentRequests.hold).toBe(false);
    expect(threadIn(stopped.model, HELD_SIBLING).agentRequests.hold).toBe(true);

    // A cleanup stop (archive/sweeper) never adds a hold either.
    const cleanup = await run(start, {
      type: "thread.session.stop",
      commandId: CommandId.make("cleanup-stop"),
      threadId: CHILD,
      cause: "cleanup",
      createdAt: at(12),
    });
    expect(threadIn(cleanup.model, CHILD).agentRequests.hold).toBe(false);
    expect(threadIn(cleanup.model, CHILD).queuedFollowUps).toMatchObject([
      { messageId: "queued-check" },
    ]);
  });

  it("refuses sending work to a child the user stopped, and refuses a fallback resend after Stop", async () => {
    const start = readModel([
      thread(PARENT, {
        session: session(PARENT, { status: "running", activeTurnId: CALLER_TURN }),
        nativeSession: "carried",
        messages: [
          {
            id: MessageId.make("m-fallback"),
            role: "user",
            text: "Try again",
            turnId: null,
            streaming: false,
            createdAt: at(1),
            updatedAt: at(1),
          },
        ],
      }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        agentRequests: { ...EMPTY_AGENT_REQUEST_STATE, hold: true, chainEpoch: 1 },
        session: session(CHILD, { status: "ready", activeTurnId: null }),
      }),
    ]);

    // Parent can't send to a held child.
    const sendExit = await Effect.runPromiseExit(
      decideOrchestrationCommand({
        readModel: start,
        command: {
          type: "thread.child.send",
          commandId: CommandId.make("send-to-held-child"),
          threadId: PARENT,
          requestId: ChildRequestId.make("req-held"),
          from: PRIMARY,
          callerTurnId: CALLER_TURN,
          childThreadId: CHILD,
          childMessageId: MessageId.make("m-held"),
          text: "Do more work",
          createdAt: at(5),
        },
      }),
    );
    expect(Exit.isFailure(sendExit)).toBe(true);

    // Fallback records chainEpoch 0; Stop bumps chainEpoch and sets hold; resend with 0 is refused.
    const fellBack = await run(start, {
      type: "thread.native-session.fall-back",
      commandId: CommandId.make("fallback-with-epoch"),
      threadId: PARENT,
      reason: "turn_failed",
      resendMessageId: MessageId.make("m-fallback"),
      chainEpoch: 0,
      createdAt: at(6),
    });
    const fallbackActivity = threadIn(fellBack.model, PARENT).activities.at(-1);
    expect(fallbackActivity?.payload).toMatchObject({
      reason: "turn_failed",
      resendMessageId: "m-fallback",
      chainEpoch: 0,
    });

    const stopped = await run(fellBack.model, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-before-resend"),
      threadId: PARENT,
      createdAt: at(7),
    });
    expect(threadIn(stopped.model, PARENT).agentRequests.hold).toBe(true);

    expect(
      await refused(stopped.model, {
        type: "thread.turn.resend",
        commandId: CommandId.make("stale-fallback-resend"),
        threadId: PARENT,
        messageId: MessageId.make("m-fallback"),
        chainEpoch: 0,
        createdAt: at(8),
      }),
    ).toBe(true);
    expect(threadIn(stopped.model, PARENT).agentRequests.hold).toBe(true);
  });

  it("deletes only the attached unarchived children named in alsoDelete and separates the rest", async () => {
    const LISTED = ThreadId.make("child-listed");
    const RACED = ThreadId.make("child-raced");
    const ARCHIVED = ThreadId.make("child-archived");
    const start = readModel([
      thread(PARENT),
      thread(LISTED, { parentThreadId: PARENT, attachedToParent: true }),
      thread(RACED, { parentThreadId: PARENT, attachedToParent: true }),
      thread(ARCHIVED, {
        parentThreadId: PARENT,
        attachedToParent: true,
        archivedAt: at(1),
      }),
    ]);

    const deleted = await run(start, {
      type: "thread.delete",
      commandId: CommandId.make("delete-with-also-delete"),
      threadId: PARENT,
      alsoDelete: [LISTED, ARCHIVED],
    });
    expect(threadIn(deleted.model, PARENT).deletedAt).not.toBeNull();
    expect(threadIn(deleted.model, LISTED).deletedAt).not.toBeNull();
    expect(threadIn(deleted.model, RACED).deletedAt).toBeNull();
    expect(threadIn(deleted.model, RACED).attachedToParent).toBe(false);
    expect(threadIn(deleted.model, ARCHIVED).deletedAt).toBeNull();
    expect(threadIn(deleted.model, ARCHIVED).attachedToParent).toBe(false);
  });

  it("leaves a descendant raised above an outside agent's access limit running on Stop", async () => {
    const RAISED = ThreadId.make("child-raised");
    const WITHIN = ThreadId.make("child-within");
    const start = readModel([
      thread(PARENT, {
        runtimeMode: "auto-accept-edits",
        session: session(PARENT, { status: "running", activeTurnId: CALLER_TURN }),
      }),
      thread(WITHIN, {
        parentThreadId: PARENT,
        attachedToParent: true,
        runtimeMode: "auto-accept-edits",
        session: session(WITHIN, { status: "running", activeTurnId: TurnId.make("within-turn") }),
      }),
      thread(RAISED, {
        parentThreadId: PARENT,
        attachedToParent: true,
        runtimeMode: "full-access",
        session: session(RAISED, { status: "running", activeTurnId: TurnId.make("raised-turn") }),
      }),
    ]);

    const stopped = await run(start, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("outside-stop"),
      threadId: PARENT,
      fromOutside: {
        connectionId: OutsideAgentConnectionId.make("conn-1"),
        name: "Outside Helper",
        access: "work",
        maxRuntimeMode: "auto-accept-edits",
      },
      createdAt: at(10),
    });
    const stoppedIds = new Set(
      stopped.events
        .filter((event) => event.type === "thread.session-stop-requested")
        .map((event) => event.payload.threadId),
    );
    expect(stoppedIds.has(WITHIN)).toBe(true);
    expect(stoppedIds.has(RAISED)).toBe(false);
  });

  it("carries requestCeiling and passBlocked across accountSwitch continues, and refuses if widened", async () => {
    const narrowCeiling = {
      runtimeMode: "auto-accept-edits" as const,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
    };
    const originalMsgId = MessageId.make("m-orig-acct");
    const origTurnId = TurnId.make("t-orig-acct");
    const base = readModel([
      thread(PARENT, { runtimeMode: "auto-accept-edits" }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        runtimeMode: "auto-accept-edits",
        messages: [
          {
            id: originalMsgId,
            role: "user",
            text: "Narrow passed work",
            turnId: null,
            streaming: false,
            fromThread: { threadId: PARENT, requestId: REQUEST, kind: "request" },
            requestCeiling: narrowCeiling,
            passBlocked: true,
            createdAt: at(1),
            updatedAt: at(1),
          },
        ],
        latestTurn: {
          turnId: origTurnId,
          state: "error",
          requestedAt: at(1),
          startedAt: at(1),
          completedAt: at(2),
          assistantMessageId: null,
        },
        session: session(CHILD, { status: "error", activeTurnId: null }),
      }),
    ]);

    // Still narrow: accountSwitch continues, carrying both requestCeiling and passBlocked.
    const switched = await run(base, {
      type: "thread.turn.start",
      commandId: CommandId.make("acct-switch-ok"),
      threadId: CHILD,
      message: {
        messageId: MessageId.make("m-acct-switch"),
        role: "user",
        text: "Continue after account switch",
        attachments: [],
      },
      trigger: "accountSwitch",
      runtimeMode: "auto-accept-edits",
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: at(5),
    });
    const switchMsg = threadIn(switched.model, CHILD).messages.at(-1);
    expect(switchMsg?.requestCeiling).toEqual(narrowCeiling);
    expect(switchMsg?.passBlocked).toBe(true);
    expect(threadIn(switched.model, CHILD).childRequests.passCeiling).toEqual(narrowCeiling);

    // Widened before accountSwitch: refused by the ceiling.
    const widened: OrchestrationReadModel = {
      ...base,
      threads: base.threads.map((entry) =>
        entry.id === CHILD ? { ...entry, runtimeMode: "full-access" } : entry,
      ),
    };
    expect(
      await refused(widened, {
        type: "thread.turn.start",
        commandId: CommandId.make("acct-switch-widened"),
        threadId: CHILD,
        message: {
          messageId: MessageId.make("m-acct-switch-widened"),
          role: "user",
          text: "Continue after account switch",
          attachments: [],
        },
        trigger: "accountSwitch",
        runtimeMode: "full-access",
        interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
        createdAt: at(6),
      }),
    ).toBe(true);

    // A parent's message steered into the user's own turn limits what continues it just the same.
    const steeredInto = (current: OrchestrationReadModel): OrchestrationReadModel => ({
      ...current,
      threads: current.threads.map((entry) =>
        entry.id === CHILD
          ? {
              ...entry,
              messages: [
                {
                  ...entry.messages[0]!,
                  id: MessageId.make("m-steered"),
                  passBlocked: undefined,
                  turnId: origTurnId,
                },
                {
                  id: MessageId.make("m-user"),
                  role: "user" as const,
                  text: "Write the changelog",
                  turnId: null,
                  streaming: false,
                  createdAt: at(1),
                  updatedAt: at(1),
                },
              ],
            }
          : entry,
      ),
    });
    const continueTurn = (runtimeMode: "auto-accept-edits" | "full-access") => ({
      type: "thread.turn.start" as const,
      commandId: CommandId.make("acct-switch-steered"),
      threadId: CHILD,
      message: {
        messageId: MessageId.make("m-acct-switch-steered"),
        role: "user" as const,
        text: "Continue after account switch",
        attachments: [],
      },
      trigger: "accountSwitch" as const,
      runtimeMode,
      interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
      createdAt: at(6),
    });
    const kept = await run(steeredInto(base), continueTurn("auto-accept-edits"));
    expect(threadIn(kept.model, CHILD).messages.at(-1)?.requestCeiling).toEqual(narrowCeiling);
    expect(await refused(steeredInto(widened), continueTurn("full-access"))).toBe(true);
    // And a continue of that continue, whose turn the message was never in.
    const continuedAndWidened: OrchestrationReadModel = {
      ...kept.model,
      threads: kept.model.threads.map((entry) =>
        entry.id === CHILD
          ? {
              ...entry,
              runtimeMode: "full-access",
              latestTurn: { ...entry.latestTurn!, turnId: TurnId.make("t-continued") },
              session: session(CHILD, { status: "error", activeTurnId: null }),
            }
          : entry,
      ),
    };
    const second = continueTurn("full-access");
    expect(
      await refused(continuedAndWidened, {
        ...second,
        commandId: CommandId.make("acct-switch-second"),
        message: { ...second.message, messageId: MessageId.make("m-acct-switch-second") },
      }),
    ).toBe(true);
  });

  it("bumps chainEpoch without adding a hold on family stop of a starting single-agent child or loose thread", async () => {
    const LOOSE = ThreadId.make("loose-starting");
    const start = readModel([
      thread(PARENT, { session: session(PARENT, { status: "ready", activeTurnId: null }) }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        session: session(CHILD, { status: "starting", activeTurnId: null }),
      }),
      thread(LOOSE, {
        parentThreadId: PARENT,
        attachedToParent: false,
        stopsWithParent: true,
        session: session(LOOSE, { status: "starting", activeTurnId: null }),
      }),
    ]);

    const stopped = await run(start, {
      type: "thread.turn.interrupt",
      commandId: CommandId.make("stop-starting-children"),
      threadId: PARENT,
      createdAt: at(10),
    });
    expect(threadIn(stopped.model, CHILD).agentRequests.chainEpoch).toBe(1);
    expect(threadIn(stopped.model, CHILD).agentRequests.hold).toBe(false);
    expect(threadIn(stopped.model, LOOSE).agentRequests.chainEpoch).toBe(1);
    expect(threadIn(stopped.model, LOOSE).agentRequests.hold).toBe(false);
  });

  it("drops a child follow-up report when the parent is frozen for a move", async () => {
    const turnId = TurnId.make("child-owed-turn");
    const start = readModel([
      thread(PARENT, {
        move: {
          transferId: "move-1" as never,
          target: { environmentId: EnvironmentId.make("env-remote"), label: "Mac mini" },
          agent: model,
          startedAt: at(1),
          phase: "sending",
          cancelRequested: false,
        },
      }),
      thread(CHILD, {
        parentThreadId: PARENT,
        attachedToParent: true,
        childRequests: {
          ...EMPTY_CHILD_REQUEST_STATE,
          owedReports: [{ turnId, deliveryEpoch: 0, attachmentEpoch: 0, createdAt: at(1) }],
        },
      }),
    ]);

    const settled = await run(start, {
      type: "thread.child-report.settle",
      commandId: CommandId.make("settle-frozen-parent"),
      threadId: CHILD,
      owed: { turnId },
      turnId,
      text: "Late report after freeze",
      createdAt: at(5),
    });
    expect(threadIn(settled.model, CHILD).childRequests.owedReports ?? []).toEqual([]);
    expect(threadIn(settled.model, PARENT).messages).toEqual([]);
    expect(threadIn(settled.model, PARENT).queuedFollowUps ?? []).toEqual([]);
  });
});

function modelSelectionOf(entry: OrchestrationThread) {
  return entry.modelSelection;
}
