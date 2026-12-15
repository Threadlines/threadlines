import {
  CommandId,
  EventId,
  GitCommandError,
  MessageId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type OrchestrationCommand,
  type OrchestrationEvent,
  type OrchestrationProjectShell,
  type OrchestrationThreadShell,
  type PullRequestDetail,
} from "@threadlines/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  ProjectionThreadMessageRepository,
  type ProjectionThreadMessage,
  type ProjectionThreadMessageRepositoryShape,
} from "../../persistence/Services/ProjectionThreadMessages.ts";
import {
  PullRequestService,
  type PullRequestServiceShape,
} from "../../pullRequest/PullRequestService.ts";
import {
  VcsStatusBroadcaster,
  type VcsStatusBroadcasterShape,
} from "../../vcs/VcsStatusBroadcaster.ts";
import {
  OrchestrationEngineService,
  type OrchestrationEngineShape,
} from "../Services/OrchestrationEngine.ts";
import {
  ProjectionSnapshotQuery,
  type ProjectionSnapshotQueryShape,
} from "../Services/ProjectionSnapshotQuery.ts";
import { ThreadPullRequestLinker } from "../Services/ThreadPullRequestLinker.ts";
import { makeThreadPullRequestLinkerLive } from "./ThreadPullRequestLinker.ts";

const THREAD_STARTED_AT = "2026-09-24T01:00:00.000Z";
const PROJECT_ID = ProjectId.make("project-threadlines");
const THREAD_ID = ThreadId.make("thread-linked-previews");
const MESSAGE_ID = MessageId.make("message-done");
const REPOSITORY = "Threadlines/threadlines";

const PROJECT: OrchestrationProjectShell = {
  id: PROJECT_ID,
  kind: "workspace",
  title: "Threadlines",
  workspaceRoot: "/repos/threadlines",
  repositoryIdentity: {
    canonicalKey: "github|threadlines/threadlines",
    locator: {
      source: "git-remote",
      remoteName: "origin",
      remoteUrl: "https://github.com/Threadlines/threadlines.git",
    },
    displayName: REPOSITORY,
    provider: "github",
    owner: "Threadlines",
    name: "threadlines",
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: THREAD_STARTED_AT,
  updatedAt: THREAD_STARTED_AT,
};

const THREAD: OrchestrationThreadShell = {
  id: THREAD_ID,
  projectId: PROJECT_ID,
  title: "Improve linked file previews",
  modelSelection: { instanceId: ProviderInstanceId.make("claude"), model: "claude-opus-5-5" },
  runtimeMode: "full-access",
  interactionMode: "default",
  branch: "threadlines/improve-linked-file-previews",
  worktreePath: "/worktrees/improve-linked-file-previews",
  effectiveCwd: null,
  goal: null,
  latestTurn: null,
  createdAt: THREAD_STARTED_AT,
  updatedAt: THREAD_STARTED_AT,
  archivedAt: null,
  pinnedAt: null,
  pullRequestAutoFix: false,
  pullRequestAutoMerge: null,
  linkedPullRequests: [],
  participants: [],
  doneOverride: null,
  lastSeenAt: null,
  session: null,
  latestUserMessageAt: null,
  hasPendingApprovals: false,
  parentThreadId: null,
  parentTurnId: null,
  attachedToParent: false,
  handedBackAt: null,
  handedBackTurnId: null,
  awaitedChildThreadCount: 0,
  pendingChildApproval: false,
  pendingSettingsChange: false,
  pendingSecretRequest: false,
  hasPendingUserInput: false,
  hasActionableProposedPlan: false,
  cumulativeDiffStat: null,
  diffStatBaselineTurnCount: 0,
};

function pullRequest(
  number: number,
  overrides: Partial<Pick<PullRequestDetail, "createdAt" | "headBranch" | "viewerIsAuthor">>,
): PullRequestDetail {
  return {
    number,
    url: `https://github.com/${REPOSITORY}/pull/${number}`,
    createdAt: "2026-09-24T02:30:00.000Z",
    headBranch: `branch-${number}`,
    viewerIsAuthor: true,
    state: "open",
    ...overrides,
  } as PullRequestDetail;
}

/** The host's answer for each number the agent might link. */
const HOST: ReadonlyMap<number, PullRequestDetail> = new Map([
  [294, pullRequest(294, { headBranch: "docs/lighter-pr-rules" })],
  // Already open before the thread started: talked about, not made here.
  [283, pullRequest(283, { createdAt: "2026-09-22T23:00:00.000Z" })],
  // The thread's own branch: found from the branch, never linked.
  [292, pullRequest(292, { headBranch: THREAD.branch! })],
  // Someone else's.
  [279, pullRequest(279, { viewerIsAuthor: false })],
]);

const MESSAGE_TEXT = [
  "Done. The new PR is [#294](https://github.com/Threadlines/threadlines/pull/294).",
  "It follows https://github.com/Threadlines/threadlines/pull/283 and leaves",
  "https://github.com/Threadlines/threadlines/pull/292 alone. Dependabot opened",
  "https://github.com/Threadlines/threadlines/pull/279, and the upstream fix is",
  "https://github.com/openai/codex/pull/9.",
].join("\n");

/** How a streamed assistant message ends: the final event carries no text. */
function finishedMessage(): OrchestrationEvent {
  return {
    sequence: 7,
    eventId: EventId.make("event-message-done"),
    aggregateKind: "thread",
    aggregateId: THREAD_ID,
    occurredAt: "2026-09-24T02:31:00.000Z",
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "thread.message-sent",
    payload: {
      threadId: THREAD_ID,
      messageId: MESSAGE_ID,
      role: "assistant",
      text: "",
      turnId: null,
      streaming: false,
      createdAt: "2026-09-24T02:31:00.000Z",
      updatedAt: "2026-09-24T02:31:00.000Z",
    },
  };
}

describe("ThreadPullRequestLinker", () => {
  let runtime: ManagedRuntime.ManagedRuntime<ThreadPullRequestLinker, unknown> | null = null;
  let scope: Scope.Closeable | null = null;

  afterEach(async () => {
    if (runtime && scope) {
      await runtime.runPromise(Scope.close(scope, Exit.void));
    }
    await runtime?.dispose();
    runtime = null;
    scope = null;
  });

  /** A started linker whose host answers each read with `answer`. */
  async function startLinker(
    answer: (number: number) => Effect.Effect<PullRequestDetail>,
    options?: {
      readonly project?: OrchestrationProjectShell;
      readonly messageText?: string;
    },
  ) {
    const domainEvents = Effect.runSync(Queue.unbounded<OrchestrationEvent>());
    const dispatched: OrchestrationCommand[] = [];
    const detailReads: number[] = [];
    const refreshRemoteStatus = vi.fn<VcsStatusBroadcasterShape["refreshRemoteStatus"]>(
      () => Effect.void,
    );
    const detailInputs: Array<{
      readonly host?: string;
      readonly repository: string;
      readonly number: number;
    }> = [];

    const orchestrationEngine: OrchestrationEngineShape = {
      readEvents: () => Stream.empty,
      readThreadEvents: () => Effect.succeed([]),
      getCommandReceipt: () => Effect.succeed(Option.none()),
      dispatch: (command) =>
        Effect.sync(() => {
          dispatched.push(command);
          return { sequence: dispatched.length };
        }),
      streamDomainEvents: Stream.fromQueue(domainEvents),
      subscribeDomainEvents: Effect.succeed(Stream.empty),
    };
    const snapshotQuery = {
      getThreadShellById: () => Effect.succeed(Option.some(THREAD)),
      getProjectShellById: () => Effect.succeed(Option.some(options?.project ?? PROJECT)),
    } as unknown as ProjectionSnapshotQueryShape;
    const threadMessages = {
      getByMessageId: () =>
        Effect.succeed(
          Option.some({
            messageId: MESSAGE_ID,
            text: options?.messageText ?? MESSAGE_TEXT,
          } as ProjectionThreadMessage),
        ),
    } as unknown as ProjectionThreadMessageRepositoryShape;
    const pullRequests = {
      detail: (input: {
        readonly host?: string;
        readonly repository: string;
        readonly number: number;
      }) =>
        Effect.suspend(() => {
          detailReads.push(input.number);
          detailInputs.push({
            ...(input.host !== undefined ? { host: input.host } : {}),
            repository: input.repository,
            number: input.number,
          });
          return answer(input.number);
        }),
    } as unknown as PullRequestServiceShape;

    runtime = ManagedRuntime.make(
      makeThreadPullRequestLinkerLive({ retryDelays: [Duration.millis(10)] }).pipe(
        Layer.provideMerge(Layer.succeed(OrchestrationEngineService, orchestrationEngine)),
        Layer.provideMerge(Layer.succeed(ProjectionSnapshotQuery, snapshotQuery)),
        Layer.provideMerge(Layer.succeed(ProjectionThreadMessageRepository, threadMessages)),
        Layer.provideMerge(Layer.succeed(PullRequestService, pullRequests)),
        Layer.provide(Layer.mock(VcsStatusBroadcaster)({ refreshRemoteStatus })),
      ),
    );
    const linker = await runtime.runPromise(Effect.service(ThreadPullRequestLinker));
    scope = await runtime.runPromise(Scope.make("sequential"));
    await runtime.runPromise(linker.start().pipe(Scope.provide(scope)));
    return {
      dispatched,
      refreshRemoteStatus,
      detailReads,
      detailInputs,
      linkCommands: () =>
        dispatched.filter((command) => command.type === "thread.pull-request.link"),
      finishMessage: () => Effect.runSync(Queue.offer(domainEvents, finishedMessage())),
    };
  }

  /** The host as the fixtures describe it. */
  const hostAnswer = (number: number) => {
    const found = HOST.get(number);
    return found ? Effect.succeed(found) : Effect.die(`unexpected read #${number}`);
  };

  it("links the pull request the agent opened on another branch, and only that one", async () => {
    const { detailReads, finishMessage, linkCommands, refreshRemoteStatus } =
      await startLinker(hostAnswer);
    finishMessage();
    // The same message again: nothing turned away is read from the host twice.
    finishMessage();
    await vi.waitFor(() => expect(detailReads.length).toBeGreaterThanOrEqual(5));

    expect(linkCommands()).toEqual([
      expect.objectContaining({
        threadId: THREAD_ID,
        number: 294,
        url: "https://github.com/Threadlines/threadlines/pull/294",
        commandId: CommandId.make(`pull-request-link:${THREAD_ID}:294`),
      }),
      // The fake thread never records the link, so the repeat dispatches
      // again, under the same command id the engine dedupes on.
      expect.objectContaining({ number: 294 }),
    ]);
    expect(detailReads.toSorted()).toEqual([279, 283, 292, 294, 294]);
    expect(refreshRemoteStatus).toHaveBeenCalledExactlyOnceWith(THREAD.worktreePath, {
      skipUpstreamFetch: true,
      allowRecentPullRequest: false,
    });
  });

  it("keeps linking other branches when the checkout refresh fails", async () => {
    const { finishMessage, linkCommands, refreshRemoteStatus } = await startLinker(hostAnswer, {
      messageText: [292, 294].map((number) => HOST.get(number)!.url).join(" "),
    });
    refreshRemoteStatus.mockReturnValue(
      Effect.fail(
        new GitCommandError({
          operation: "status",
          command: "git status",
          cwd: THREAD.worktreePath!,
          detail: "Checkout unavailable",
        }),
      ),
    );
    finishMessage();
    await vi.waitFor(() => expect(linkCommands()[0]).toMatchObject({ number: 294 }));
    expect(refreshRemoteStatus).toHaveBeenCalled();
  });

  it("reads the message again when the host did not answer, and links it then", async () => {
    let failures = 1;
    const { finishMessage, linkCommands } = await startLinker((number) =>
      number === 294 && failures-- > 0 ? Effect.die("GitHub did not answer") : hostAnswer(number),
    );
    finishMessage();

    await vi.waitFor(() => expect(linkCommands()).toHaveLength(1));
    expect(linkCommands()[0]).toMatchObject({ number: 294 });
  });

  it("links a custom-domain GHES pull request for a GHES project and ignores github.com URLs", async () => {
    const ghesProject: OrchestrationProjectShell = {
      ...PROJECT,
      repositoryIdentity: {
        canonicalKey: "git.corp.internal/Threadlines/threadlines",
        host: "git.corp.internal",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://git.corp.internal/Threadlines/threadlines.git",
        },
        displayName: REPOSITORY,
        provider: "github",
        owner: "Threadlines",
        name: "threadlines",
      },
    };
    const { detailInputs, finishMessage, linkCommands } = await startLinker(
      (number) =>
        Effect.succeed({
          ...pullRequest(number, { headBranch: "docs/ghes-fix" }),
          url: `https://git.corp.internal/${REPOSITORY}/pull/${number}`,
          host: "git.corp.internal",
        } as PullRequestDetail),
      {
        project: ghesProject,
        messageText: [
          "Upstream discussion is at https://github.com/Threadlines/threadlines/pull/101.",
          "Opened the enterprise PR at https://git.corp.internal/Threadlines/threadlines/pull/294.",
        ].join("\n"),
      },
    );

    finishMessage();
    await vi.waitFor(() => expect(linkCommands()).toHaveLength(1));

    expect(detailInputs).toEqual([
      {
        host: "git.corp.internal",
        repository: REPOSITORY,
        number: 294,
      },
    ]);
    expect(linkCommands()[0]).toMatchObject({
      threadId: THREAD_ID,
      number: 294,
      url: "https://git.corp.internal/Threadlines/threadlines/pull/294",
    });
  });

  it("links a self-hosted GitLab merge request for a GitLab project and ignores gitlab.com URLs", async () => {
    const gitlabRepo = "acme/platform/api";
    const gitlabProject: OrchestrationProjectShell = {
      ...PROJECT,
      repositoryIdentity: {
        canonicalKey: `gitlab.acme.internal/${gitlabRepo}`,
        host: "gitlab.acme.internal",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://gitlab.acme.internal/${gitlabRepo}.git`,
        },
        displayName: gitlabRepo,
        provider: "gitlab",
        owner: "acme/platform",
        name: "api",
      },
    };
    const { detailInputs, finishMessage, linkCommands } = await startLinker(
      (number) =>
        Effect.succeed({
          ...pullRequest(number, { headBranch: "feat/gitlab-mr" }),
          provider: "gitlab",
          url: `https://gitlab.acme.internal/${gitlabRepo}/-/merge_requests/${number}`,
          host: "gitlab.acme.internal",
        } as PullRequestDetail),
      {
        project: gitlabProject,
        messageText: [
          "Reference: https://gitlab.com/acme/platform/api/-/merge_requests/11.",
          "Opened [!19](https://gitlab.acme.internal/acme/platform/api/-/merge_requests/19/diffs).",
        ].join("\n"),
      },
    );

    finishMessage();
    await vi.waitFor(() => expect(linkCommands()).toHaveLength(1));

    expect(detailInputs).toEqual([
      {
        host: "gitlab.acme.internal",
        repository: gitlabRepo,
        number: 19,
      },
    ]);
    expect(linkCommands()[0]).toMatchObject({
      threadId: THREAD_ID,
      number: 19,
      url: `https://gitlab.acme.internal/${gitlabRepo}/-/merge_requests/19`,
    });
  });

  it("retries instead of permanently declining when viewer identity is temporarily unknown", async () => {
    let attempts = 0;
    const { finishMessage, linkCommands } = await startLinker(
      (number) => {
        attempts += 1;
        return Effect.succeed({
          ...pullRequest(number, {
            headBranch: "feat/viewer-blip",
            viewerIsAuthor: attempts > 1,
          }),
          viewer: {
            canWrite: true,
            writeAccess: "allowed",
            canReview: false,
            canManage: true,
          },
        } as PullRequestDetail);
      },
      {
        messageText: "Opened https://github.com/Threadlines/threadlines/pull/294.",
      },
    );

    finishMessage();
    await vi.waitFor(() => expect(linkCommands()).toHaveLength(1));
    expect(attempts).toBe(2);
    expect(linkCommands()[0]).toMatchObject({ number: 294 });
  });

  it("links a Bitbucket Cloud pull request authored by the viewer", async () => {
    const bitbucketRepo = "acme/widgets";
    const bitbucketProject: OrchestrationProjectShell = {
      ...PROJECT,
      repositoryIdentity: {
        canonicalKey: `bitbucket.org/${bitbucketRepo}`,
        host: "bitbucket.org",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://bitbucket.org/${bitbucketRepo}.git`,
        },
        displayName: bitbucketRepo,
        provider: "bitbucket",
        owner: "acme",
        name: "widgets",
      },
    };
    const { detailInputs, finishMessage, linkCommands } = await startLinker(
      (number) =>
        Effect.succeed({
          ...pullRequest(number, { headBranch: "feat/bitbucket-pr" }),
          provider: "bitbucket",
          url: `https://bitbucket.org/${bitbucketRepo}/pull-requests/${number}`,
          host: "bitbucket.org",
        } as PullRequestDetail),
      {
        project: bitbucketProject,
        messageText:
          "Opened [#31](https://bitbucket.org/acme/widgets/pull-requests/31/diff) for review.",
      },
    );

    finishMessage();
    await vi.waitFor(() => expect(linkCommands()).toHaveLength(1));

    expect(detailInputs).toEqual([
      {
        host: "bitbucket.org",
        repository: bitbucketRepo,
        number: 31,
      },
    ]);
    expect(linkCommands()[0]).toMatchObject({
      threadId: THREAD_ID,
      number: 31,
      url: `https://bitbucket.org/${bitbucketRepo}/pull-requests/31`,
    });
  });

  it("links an Azure DevOps pull request authored by the viewer across dev.azure.com and visualstudio.com URLs", async () => {
    const azureRepo = "acme/Platform/tools";
    const azureProject: OrchestrationProjectShell = {
      ...PROJECT,
      repositoryIdentity: {
        canonicalKey: "dev.azure.com/acme/platform/_git/tools",
        host: "dev.azure.com",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://dev.azure.com/acme/Platform/_git/tools",
        },
        displayName: "acme/Platform/_git/tools",
        provider: "azure-devops",
        owner: "acme/Platform",
        name: "tools",
      },
    };
    const { detailInputs, finishMessage, linkCommands } = await startLinker(
      (number) =>
        Effect.succeed({
          ...pullRequest(number, { headBranch: "feat/azure-pr" }),
          provider: "azure-devops",
          url: `https://dev.azure.com/acme/Platform/_git/tools/pullrequest/${number}`,
          host: "dev.azure.com",
        } as PullRequestDetail),
      {
        project: azureProject,
        messageText: [
          "Opened [#74](https://acme.visualstudio.com/Platform/_git/tools/pullrequest/74?_a=files).",
          "Also discussed https://dev.azure.com/acme/OtherProject/_git/tools/pullrequest/12.",
        ].join("\n"),
      },
    );

    finishMessage();
    await vi.waitFor(() => expect(linkCommands()).toHaveLength(1));

    expect(detailInputs).toEqual([
      {
        host: "dev.azure.com",
        repository: azureRepo,
        number: 74,
      },
    ]);
    expect(linkCommands()[0]).toMatchObject({
      threadId: THREAD_ID,
      number: 74,
      url: "https://dev.azure.com/acme/Platform/_git/tools/pullrequest/74",
    });
  });

  it("links a custom-port Gitea/Forgejo pull request and ignores other hosts and ports", async () => {
    const giteaRepo = "team/app";
    const giteaProject: OrchestrationProjectShell = {
      ...PROJECT,
      repositoryIdentity: {
        canonicalKey: `git.corp.internal:8443/${giteaRepo}`,
        host: "git.corp.internal:8443",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: `https://git.corp.internal:8443/${giteaRepo}.git`,
        },
        displayName: giteaRepo,
        provider: "gitea",
        owner: "team",
        name: "app",
      },
    };
    const { detailInputs, finishMessage, linkCommands } = await startLinker(
      (number) =>
        Effect.succeed({
          ...pullRequest(number, { headBranch: "feat/gitea-pr" }),
          provider: "gitea",
          url: `https://git.corp.internal:8443/${giteaRepo}/pulls/${number}`,
          host: "git.corp.internal:8443",
        } as PullRequestDetail),
      {
        project: giteaProject,
        messageText: [
          "Other port: https://git.corp.internal:9443/team/app/pulls/88.",
          "Other host: https://codeberg.org/team/app/pulls/11.",
          "Opened [#19](https://git.corp.internal:8443/team/app/pulls/19/files).",
        ].join("\n"),
      },
    );

    finishMessage();
    await vi.waitFor(() => expect(linkCommands()).toHaveLength(1));

    expect(detailInputs).toEqual([
      {
        host: "git.corp.internal:8443",
        repository: giteaRepo,
        number: 19,
      },
    ]);
    expect(linkCommands()[0]).toMatchObject({
      threadId: THREAD_ID,
      number: 19,
      url: "https://git.corp.internal:8443/team/app/pulls/19",
    });
  });
});
