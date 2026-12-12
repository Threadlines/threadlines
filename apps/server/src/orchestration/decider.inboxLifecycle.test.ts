import {
  CommandId,
  DEFAULT_PROVIDER_INTERACTION_MODE,
  EventId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  ThreadParticipantId,
  TurnId,
  type OrchestrationCommand,
  type OrchestrationThread,
  type OrchestrationReadModel,
  EMPTY_AGENT_REQUEST_STATE,
  EMPTY_CHILD_REQUEST_STATE,
} from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vite-plus/test";

import { decideOrchestrationCommand } from "./decider.ts";

const now = "2026-01-01T00:00:00.000Z";
const threadId = ThreadId.make("thread-inbox");

function makeReadModel(): OrchestrationReadModel {
  return {
    snapshotSequence: 1,
    updatedAt: now,
    projects: [],
    threads: [
      {
        id: threadId,
        projectId: ProjectId.make("project-inbox"),
        title: "Inbox Thread",
        modelSelection: {
          instanceId: ProviderInstanceId.make("codex"),
          model: "gpt-5-codex",
        },
        runtimeMode: "full-access",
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
      },
    ],
  };
}

describe("decider inbox lifecycle", () => {
  it("rechecks the asking turn and open questions when a tool card reaches the queue", async () => {
    const model = makeReadModel();
    const turnId = TurnId.make("turn-choice");
    const other = ThreadParticipantId.make("participant-other");
    const activity = {
      id: EventId.make("current"),
      kind: "user-input.requested",
      tone: "info" as const,
      turnId,
      summary: "User input requested",
      createdAt: now,
      payload: { requestId: "current", responseMode: "message", isBlocking: false, questions: [] },
    };
    const command: OrchestrationCommand = {
      type: "thread.activity.append",
      commandId: CommandId.make("new-choice"),
      threadId,
      requireActiveQuestionTurn: true,
      activity,
      createdAt: now,
    };
    const session = {
      threadId,
      activeTurnId: turnId,
      status: "running" as const,
      runtimeMode: "full-access" as const,
      providerName: "codex",
      updatedAt: now,
      lastError: null,
    };
    const pending = {
      ...activity,
      id: EventId.make("earlier"),
      payload: { ...activity.payload, requestId: "earlier" },
    };
    const post = (changes: Partial<OrchestrationThread>) =>
      Effect.runPromise(
        decideOrchestrationCommand({
          command,
          readModel: { ...model, threads: [{ ...model.threads[0]!, session, ...changes }] },
        }),
      );
    await expect(post({ activities: [pending] })).rejects.toThrow("already open");
    await expect(
      post({ session: { ...session, activeTurnId: TurnId.make("later") } }),
    ).rejects.toThrow("turn");
    await expect(post({ session: { ...session, participantId: other } })).rejects.toThrow("turn");
    await expect(post({ archivedAt: now })).rejects.toThrow("turn");
    await expect(
      post({ activities: [{ ...pending, participantId: other }] }),
    ).resolves.toMatchObject({
      type: "thread.activity-appended",
      payload: { activity },
    });
  });

  it("stores the client's stamp verbatim so the inbox can weigh it against activity", async () => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.done-override.set",
          commandId: CommandId.make("cmd-done-override"),
          threadId,
          state: "done",
          at: "2026-01-02T09:30:00.000Z",
        },
        readModel: makeReadModel(),
      }),
    );
    const event = Array.isArray(decided) ? decided[0] : decided;

    expect(event).toMatchObject({
      type: "thread.done-override-set",
      aggregateKind: "thread",
      aggregateId: threadId,
      payload: { threadId, state: "done", at: "2026-01-02T09:30:00.000Z" },
    });
    // Filing a thread is not work on it: an `updatedAt` here would make the
    // override look fresher than the activity it is supposed to be judged
    // against, and would restart the auto-wrap idle clock.
    expect(event?.payload).not.toHaveProperty("updatedAt");
  });

  it("accepts a seen stamp that moves backwards, which is how mark-unread works", async () => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.seen.set",
          commandId: CommandId.make("cmd-seen-backwards"),
          threadId,
          at: "1999-01-01T00:00:00.000Z",
        },
        readModel: makeReadModel(),
      }),
    );
    const event = Array.isArray(decided) ? decided[0] : decided;

    expect(event).toMatchObject({
      type: "thread.seen-set",
      payload: { threadId, at: "1999-01-01T00:00:00.000Z" },
    });
    expect(event?.payload).not.toHaveProperty("updatedAt");
  });

  it("records the pull request auto-fix switch, and refuses it on an archived thread", async () => {
    const decided = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-auto-fix-on"),
          threadId,
          autoFix: true,
        },
        readModel: makeReadModel(),
      }),
    );
    const event = Array.isArray(decided) ? decided[0] : decided;

    expect(event).toMatchObject({
      type: "thread.pull-request-automation-changed",
      aggregateKind: "thread",
      aggregateId: threadId,
      payload: { threadId, autoFix: true },
    });
    // Unlike filing, arming the watcher is work on the thread, so it stamps.
    expect(event?.payload).toHaveProperty("updatedAt");

    const archived = makeReadModel();
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.pull-request-automation.set",
            commandId: CommandId.make("cmd-auto-fix-archived"),
            threadId,
            autoFix: true,
          },
          readModel: {
            ...archived,
            threads: archived.threads.map((thread) => ({ ...thread, archivedAt: now })),
          },
        }),
      ),
    ).rejects.toThrow("already archived");
  });

  it("links a pull request once, holds switches for it, and takes one on by number", async () => {
    const decide = (
      command: Parameters<typeof decideOrchestrationCommand>[0]["command"],
      readModel = makeReadModel(),
    ) =>
      Effect.runPromise(decideOrchestrationCommand({ command, readModel })).then((decided) =>
        Array.isArray(decided) ? decided[0] : decided,
      );
    const url = "https://github.com/acme/widgets/pull/294";

    expect(
      await decide({
        type: "thread.pull-request.link",
        commandId: CommandId.make("cmd-link"),
        threadId,
        number: 294,
        url,
        createdAt: now,
      }),
    ).toMatchObject({
      type: "thread.pull-request-linked",
      payload: { threadId, number: 294, url, linkedAt: now },
    });

    const gitlabUrl =
      "https://gitlab.acme.internal/acme/platform/widgets/-/merge_requests/77/diffs";
    expect(
      await decide({
        type: "thread.pull-request.link",
        commandId: CommandId.make("cmd-link-gitlab"),
        threadId,
        number: 77,
        url: gitlabUrl,
        createdAt: now,
      }),
    ).toMatchObject({
      type: "thread.pull-request-linked",
      payload: { threadId, number: 77, url: gitlabUrl, linkedAt: now },
    });

    const bitbucketUrl = "https://bitbucket.org/acme/widgets/pull-requests/88/diff";
    expect(
      await decide({
        type: "thread.pull-request.link",
        commandId: CommandId.make("cmd-link-bitbucket"),
        threadId,
        number: 88,
        url: bitbucketUrl,
        createdAt: now,
      }),
    ).toMatchObject({
      type: "thread.pull-request-linked",
      payload: { threadId, number: 88, url: bitbucketUrl, linkedAt: now },
    });

    const linked = makeReadModel();
    const withLinked: OrchestrationReadModel = {
      ...linked,
      threads: linked.threads.map((thread) => ({
        ...thread,
        linkedPullRequests: [{ number: 294, url, autoFix: false, autoMerge: null }],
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
      })),
    };
    await expect(
      decide(
        {
          type: "thread.pull-request.link",
          commandId: CommandId.make("cmd-link-again"),
          threadId,
          number: 294,
          url,
          createdAt: now,
        },
        withLinked,
      ),
    ).rejects.toThrow("already linked");

    expect(
      await decide(
        {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-linked-merge"),
          threadId,
          pullRequestNumber: 294,
          autoMerge: "squash",
        },
        withLinked,
      ),
    ).toMatchObject({
      type: "thread.pull-request-automation-changed",
      payload: { threadId, pullRequestNumber: 294, autoMerge: "squash" },
    });
    expect(
      await decide(
        {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-linked-fix"),
          threadId,
          pullRequestNumber: 294,
          autoFix: true,
        },
        withLinked,
      ),
    ).toMatchObject({
      type: "thread.pull-request-automation-changed",
      payload: { threadId, pullRequestNumber: 294, autoFix: true },
    });

    // A switch set on a pull request the thread does not hold yet takes it on
    // by number, from an address that names it.
    const takenOn = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-own-fix"),
          threadId,
          pullRequestNumber: 295,
          pullRequestUrl: "https://github.example.com/acme/widgets/pull/295",
          autoFix: true,
        },
        readModel: withLinked,
      }),
    );
    expect(takenOn).toMatchObject([
      {
        type: "thread.pull-request-linked",
        payload: {
          threadId,
          number: 295,
          url: "https://github.example.com/acme/widgets/pull/295",
        },
      },
      {
        type: "thread.pull-request-automation-changed",
        payload: { threadId, pullRequestNumber: 295, autoFix: true },
      },
    ]);
    await expect(
      decide(
        {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-unlinked-merge"),
          threadId,
          pullRequestNumber: 295,
          autoMerge: "squash",
        },
        withLinked,
      ),
    ).rejects.toThrow("is not linked");
    await expect(
      decide(
        {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-misnamed-merge"),
          threadId,
          pullRequestNumber: 295,
          pullRequestUrl: url,
          autoMerge: "squash",
        },
        withLinked,
      ),
    ).rejects.toThrow("is not pull request #295");

    // Gitea/Forgejo (/pulls/<n>) and Azure DevOps (/pullrequest/<n>) links
    // are accepted by pathname, while query-string spoofing is rejected.
    const giteaTakenOn = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-gitea-fix"),
          threadId,
          pullRequestNumber: 12,
          pullRequestUrl: "https://git.corp.internal:8443/team/app/pulls/12/files",
          autoFix: true,
        },
        readModel: withLinked,
      }),
    );
    expect(giteaTakenOn).toMatchObject([
      {
        type: "thread.pull-request-linked",
        payload: {
          threadId,
          number: 12,
          url: "https://git.corp.internal:8443/team/app/pulls/12/files",
        },
      },
      {
        type: "thread.pull-request-automation-changed",
        payload: { threadId, pullRequestNumber: 12, autoFix: true },
      },
    ]);
    const azureTakenOn = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-azure-fix"),
          threadId,
          pullRequestNumber: 88,
          pullRequestUrl: "https://dev.azure.com/acme/Platform/_git/tools/pullrequest/88",
          autoFix: true,
        },
        readModel: withLinked,
      }),
    );
    expect(azureTakenOn).toMatchObject([
      {
        type: "thread.pull-request-linked",
        payload: {
          threadId,
          number: 88,
          url: "https://dev.azure.com/acme/Platform/_git/tools/pullrequest/88",
        },
      },
      {
        type: "thread.pull-request-automation-changed",
        payload: { threadId, pullRequestNumber: 88, autoFix: true },
      },
    ]);
    await expect(
      decide(
        {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-spoofed-query"),
          threadId,
          pullRequestNumber: 34,
          pullRequestUrl: "https://codeberg.org/team/app/pulls/12/files?return=/pulls/34",
          autoFix: true,
        },
        withLinked,
      ),
    ).rejects.toThrow("is not pull request #34");

    // Nested GitLab groups containing a `pull` segment still resolve the MR number.
    const nestedGitLab = await Effect.runPromise(
      decideOrchestrationCommand({
        command: {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-nested-gitlab"),
          threadId,
          pullRequestNumber: 42,
          pullRequestUrl: "https://gitlab.example.com/team/tools/pull/2026/-/merge_requests/42",
          autoFix: true,
        },
        readModel: withLinked,
      }),
    );
    expect(nestedGitLab).toMatchObject([
      {
        type: "thread.pull-request-linked",
        payload: { threadId, number: 42 },
      },
      {
        type: "thread.pull-request-automation-changed",
        payload: { threadId, pullRequestNumber: 42, autoFix: true },
      },
    ]);

    // When a PR number is already linked, a command passing a URL for another
    // host/port under that same number must be rejected rather than arming the
    // existing link.
    const withGiteaPort8443 = {
      ...withLinked,
      threads: withLinked.threads.map((entry) =>
        entry.id === threadId
          ? {
              ...entry,
              linkedPullRequests: [
                ...entry.linkedPullRequests,
                {
                  number: 12,
                  url: "https://git.corp.internal:8443/team/app/pulls/12",
                  autoFix: false,
                  autoMerge: null,
                  linkedAt: now,
                },
              ],
            }
          : entry,
      ),
    };
    await expect(
      decide(
        {
          type: "thread.pull-request-automation.set",
          commandId: CommandId.make("cmd-wrong-port-linked"),
          threadId,
          pullRequestNumber: 12,
          pullRequestUrl: "https://git.corp.internal:9443/team/app/pulls/12",
          autoFix: true,
        },
        withGiteaPort8443,
      ),
    ).rejects.toThrow("does not match linked pull request #12");
  });

  it("rejects filing a thread that does not exist", async () => {
    await expect(
      Effect.runPromise(
        decideOrchestrationCommand({
          command: {
            type: "thread.done-override.set",
            commandId: CommandId.make("cmd-done-missing"),
            threadId: ThreadId.make("thread-missing"),
            state: "done",
            at: now,
          },
          readModel: makeReadModel(),
        }),
      ),
    ).rejects.toThrow("does not exist");
  });
});
