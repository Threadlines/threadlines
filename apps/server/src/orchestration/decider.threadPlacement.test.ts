import {
  ChildRequestBatchId,
  ChildRequestId,
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
  EnvironmentId,
  MessageId,
  type OrchestrationChildRequest,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationReadModel,
  type OrchestrationThread,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  TurnId,
} from "@threadlines/contracts";
import { PLACEMENT_REFUSALS } from "@threadlines/shared/threadPlacement";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";
import { projectEvent } from "./projector.ts";

const now = "2026-12-25T10:00:00.000Z";
const later = "2026-12-25T10:05:00.000Z";
const WEB = ProjectId.make("web");
const API = ProjectId.make("api");
const CHATS = ProjectId.make("chats");
const PARENT = ThreadId.make("parent");
const OTHER = ThreadId.make("other");
const THIRD = ThreadId.make("third");
const STARTED = ThreadId.make("started");
const LEAD = ThreadId.make("lead");
const CHAT = ThreadId.make("chat");
const TURN = TurnId.make("turn-1");
const model = { instanceId: ProviderInstanceId.make("claudeAgent"), model: "opus-5-5" };

function thread(id: ThreadId, overrides: Partial<OrchestrationThread> = {}): OrchestrationThread {
  return {
    id,
    projectId: WEB,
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

const project = (id: ProjectId, overrides: object = {}) => ({
  id,
  kind: "workspace" as const,
  title: id,
  workspaceRoot: `/${id}`,
  defaultModelSelection: null,
  scripts: [],
  createdAt: now,
  updatedAt: now,
  deletedAt: null,
  ...overrides,
});

const readModel = (threads: ReadonlyArray<OrchestrationThread>): OrchestrationReadModel => ({
  snapshotSequence: 1,
  updatedAt: now,
  projects: [
    project(WEB, { leadThreadId: LEAD }),
    project(API),
    project(CHATS, { kind: "general-chat" }),
  ],
  threads,
});

/** A child the parent's agent started, attached unless told otherwise. */
const started = (overrides: Partial<OrchestrationThread> = {}) =>
  thread(STARTED, { parentThreadId: PARENT, attachedToParent: true, ...overrides });

const openRequest = (childThreadId: ThreadId): OrchestrationChildRequest => ({
  requestId: ChildRequestId.make("request-1"),
  batchId: ChildRequestBatchId.make("batch-1"),
  callerTurnId: TURN,
  from: { participantId: null },
  kind: "start",
  deliveryEpoch: 0,
  status: "running",
  childThreadId,
  childMessageId: MessageId.make("child-message"),
  createdAt: now,
});

const place = (
  threadId: ThreadId,
  underThreadId: ThreadId | null,
  childOrder?: ThreadId[],
): OrchestrationCommand => ({
  type: "thread.place",
  commandId: CommandId.make("place"),
  threadId,
  underThreadId,
  ...(childOrder === undefined ? {} : { childOrder }),
  createdAt: later,
});

async function run(current: OrchestrationReadModel, command: OrchestrationCommand) {
  const decided = await Effect.runPromise(
    decideOrchestrationCommand({ command, readModel: current }),
  );
  const events = (Array.isArray(decided) ? decided : [decided]) as ReadonlyArray<
    Omit<OrchestrationEvent, "sequence">
  >;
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

const refusalOf = (current: OrchestrationReadModel, command: OrchestrationCommand) =>
  Effect.runPromise(
    decideOrchestrationCommand({ command, readModel: current }).pipe(
      Effect.as(null),
      Effect.catch((error) => Effect.succeed("detail" in error ? error.detail : String(error))),
    ),
  );

const threadIn = (current: OrchestrationReadModel, id: ThreadId) =>
  current.threads.find((entry) => entry.id === id)!;

describe("putting threads under one another", () => {
  it("puts a thread from another project under one, in the place given, and takes it out again", async () => {
    const placed = await run(
      readModel([thread(PARENT), thread(OTHER, { projectId: API }), started()]),
      place(OTHER, PARENT, [OTHER, STARTED]),
    );
    expect(threadIn(placed.model, PARENT).childOrder).toEqual([OTHER, STARTED]);
    // Only its place changed: it is not the parent's agent's thread, and
    // organizing it is not work on it.
    expect(threadIn(placed.model, OTHER)).toEqual({
      ...thread(OTHER, { projectId: API }),
      placedUnderThreadId: PARENT,
    });

    const out = await run(placed.model, place(OTHER, null));
    expect(threadIn(out.model, OTHER).placedUnderThreadId).toBeNull();
  });

  it("gives the parent's agent no say over a thread put under it, and leaves it be when the parent goes", async () => {
    const parent = thread(PARENT, {
      session: {
        threadId: PARENT,
        status: "running",
        providerName: "claudeAgent",
        providerInstanceId: ProviderInstanceId.make("claudeAgent"),
        runtimeMode: "auto-accept-edits",
        activeTurnId: TURN,
        lastError: null,
        updatedAt: now,
      },
    });
    const { model: current } = await run(readModel([parent, thread(OTHER)]), place(OTHER, PARENT));
    expect(
      await refusalOf(current, {
        type: "thread.child.send",
        commandId: CommandId.make("send"),
        threadId: PARENT,
        requestId: ChildRequestId.make("send-1"),
        from: { participantId: null },
        callerTurnId: TURN,
        childThreadId: OTHER,
        childMessageId: MessageId.make("send-message"),
        text: "Do this too",
        createdAt: later,
      }),
    ).toContain("not a thread you started");

    const archived = await run(current, {
      type: "thread.archive",
      commandId: CommandId.make("archive"),
      threadId: PARENT,
    });
    expect(archived.events.map((event) => event.aggregateId)).not.toContain(OTHER);
    expect(threadIn(archived.model, OTHER)).toMatchObject({
      archivedAt: null,
      // Kept, so it sits there again once the parent is back.
      placedUnderThreadId: PARENT,
    });
  });

  it("says why a thread can't go under another", async () => {
    const current = readModel([
      thread(PARENT, { placedUnderThreadId: OTHER }),
      thread(OTHER),
      thread(THIRD),
      started(),
      thread(LEAD),
      thread(CHAT, { projectId: CHATS }),
      thread(ThreadId.make("archived"), { archivedAt: now }),
      thread(ThreadId.make("elsewhere"), {
        remoteOrigin: {
          linkDeviceId: "studio-link",
          environmentId: EnvironmentId.make("studio"),
          environmentLabel: "Studio",
          threadId: PARENT,
          threadTitle: "Parent",
        },
      }),
    ]);
    const cases: ReadonlyArray<readonly [ThreadId, ThreadId, string]> = [
      [THIRD, THIRD, PLACEMENT_REFUSALS.itself],
      // A cycle: the one it would go under is under it.
      [OTHER, PARENT, PLACEMENT_REFUSALS.hasThreads],
      [THIRD, PARENT, PLACEMENT_REFUSALS.nested],
      [THIRD, STARTED, PLACEMENT_REFUSALS.nested],
      [LEAD, THIRD, PLACEMENT_REFUSALS.lead],
      [THIRD, CHAT, PLACEMENT_REFUSALS.generalChat],
      [THIRD, ThreadId.make("archived"), PLACEMENT_REFUSALS.underArchived],
      [ThreadId.make("elsewhere"), THIRD, PLACEMENT_REFUSALS.startedElsewhere],
      [THIRD, ThreadId.make("nowhere"), PLACEMENT_REFUSALS.gone],
    ];
    for (const [threadId, under, refusal] of cases) {
      expect(await refusalOf(current, place(threadId, under)), `${threadId} → ${under}`).toBe(
        refusal,
      );
    }
  });

  it("moves a thread an agent started only while that agent waits for nothing from it", async () => {
    const waiting = [
      thread(PARENT, {
        childRequests: { ...EMPTY_CHILD_REQUEST_STATE, open: [openRequest(STARTED)] },
      }),
      started(),
      thread(OTHER),
    ];
    // Its request was taken back, but its words are still queued here: they
    // would run once the thread is its own.
    const takenBack = [
      thread(PARENT),
      started({
        queuedFollowUps: [
          {
            messageId: MessageId.make("child-message"),
            text: "Do this next",
            attachments: [],
            fromThread: {
              kind: "request",
              threadId: PARENT,
              requestId: ChildRequestId.make("request-1"),
            },
            runtimeMode: "auto-accept-edits",
            interactionMode: DEFAULT_PROVIDER_INTERACTION_MODE,
            createdAt: now,
          },
        ],
      }),
      thread(OTHER),
    ];
    for (const [threads, refusal] of [
      [waiting, "is waiting on this thread"],
      [takenBack, "still has a queued message in this thread"],
    ] as const) {
      for (const command of [place(STARTED, OTHER), place(STARTED, null)]) {
        expect(await refusalOf(readModel(threads), command)).toContain(refusal);
      }
    }

    const moved = await run(
      readModel([thread(PARENT), started(), thread(OTHER)]),
      place(STARTED, OTHER),
    );
    expect(threadIn(moved.model, STARTED)).toMatchObject({
      attachedToParent: false,
      parentThreadId: PARENT,
      placedUnderThreadId: OTHER,
    });
    // Put back in its starter's family, it leaves the other thread.
    const back = await run(moved.model, {
      type: "thread.parent-attachment.set",
      commandId: CommandId.make("back"),
      threadId: STARTED,
      attached: true,
      createdAt: later,
    });
    expect(threadIn(back.model, STARTED)).toMatchObject({
      attachedToParent: true,
      placedUnderThreadId: null,
    });
  });

  it("drops a place under an archived thread once others go under it, so bringing that one back nests nothing twice", async () => {
    const current = readModel([
      thread(PARENT, { archivedAt: now }),
      thread(OTHER, { placedUnderThreadId: PARENT }),
      thread(THIRD),
    ]);
    const placed = await run(current, place(THIRD, OTHER));
    expect(threadIn(placed.model, OTHER).placedUnderThreadId).toBeNull();
    expect(threadIn(placed.model, THIRD).placedUnderThreadId).toBe(OTHER);
  });

  it("drops the places of archived threads under one that goes under another", async () => {
    const archived = ThreadId.make("archived");
    const current = readModel([
      thread(PARENT),
      thread(OTHER),
      started(),
      thread(archived, { placedUnderThreadId: OTHER, archivedAt: now }),
    ]);
    const placed = await run(current, place(OTHER, PARENT));
    expect(threadIn(placed.model, OTHER).placedUnderThreadId).toBe(PARENT);
    expect(threadIn(placed.model, archived).placedUnderThreadId).toBeNull();
  });

  it("moves a thread that becomes the lead chat back to the top", async () => {
    const lead = await run(
      readModel([thread(PARENT), thread(OTHER, { placedUnderThreadId: PARENT })]),
      {
        type: "project.lead.set",
        commandId: CommandId.make("lead"),
        projectId: WEB,
        threadId: OTHER,
      },
    );
    expect(threadIn(lead.model, OTHER).placedUnderThreadId).toBeNull();
    expect(lead.model.projects.find((entry) => entry.id === WEB)?.leadThreadId).toBe(OTHER);
  });

  it("orders the threads under one, each named once", async () => {
    const ordered = await run(
      readModel([thread(PARENT), started(), thread(OTHER, { placedUnderThreadId: PARENT })]),
      {
        type: "thread.child-order.set",
        commandId: CommandId.make("order"),
        threadId: PARENT,
        childOrder: [OTHER, STARTED, OTHER],
        createdAt: later,
      },
    );
    expect(threadIn(ordered.model, PARENT)).toMatchObject({
      childOrder: [OTHER, STARTED],
      updatedAt: now,
    });
  });
});
