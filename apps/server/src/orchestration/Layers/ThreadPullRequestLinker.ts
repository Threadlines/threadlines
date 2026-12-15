import {
  CommandId,
  type OrchestrationEvent,
  type OrchestrationThreadShell,
  type PullRequestDetail,
} from "@threadlines/contracts";
import { makeDrainableWorker, type DrainableWorker } from "@threadlines/shared/DrainableWorker";
import {
  changeRequestRepositoryName,
  defaultSourceControlHost,
  findChangeRequestUrls,
  repositoryHostOf,
} from "@threadlines/shared/sourceControl";
import { resolveThreadWorkingCwd } from "@threadlines/shared/threadCwd";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ProjectionThreadMessageRepository } from "../../persistence/Services/ProjectionThreadMessages.ts";
import { PullRequestService } from "../../pullRequest/PullRequestService.ts";
import { VcsStatusBroadcaster } from "../../vcs/VcsStatusBroadcaster.ts";
import { OrchestrationEngineService } from "../Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../Services/ProjectionSnapshotQuery.ts";
import {
  ThreadPullRequestLinker,
  type ThreadPullRequestLinkerShape,
} from "../Services/ThreadPullRequestLinker.ts";

type MessageSentEvent = Extract<OrchestrationEvent, { type: "thread.message-sent" }>;

/** GitHub, GitLab, Bitbucket Cloud, Azure DevOps, and Gitea/Forgejo change requests are read out of messages. */
function toSupportedProvider(
  provider: string | undefined,
): "github" | "gitlab" | "bitbucket" | "azure-devops" | "gitea" | null {
  return provider === "github" ||
    provider === "gitlab" ||
    provider === "bitbucket" ||
    provider === "azure-devops" ||
    provider === "gitea"
    ? provider
    : null;
}

const CHANGE_REQUEST_LINK_HINT_PATTERN =
  /https:\/\/[^/\s]+\/[^/\s]+(?:\/[^/\s]+)+\/(?:pull|pulls|pull-requests|pullrequest|(?:-\/)?merge_requests)\/\d+/i;

const nowIso = Effect.map(DateTime.now, DateTime.formatIso);

/**
 * How long to wait before reading a message's pull requests again when the
 * host did not answer. A final message is often the only place the agent
 * names the pull request it opened, so a blip at that moment must not lose it.
 */
const DEFAULT_RETRY_DELAYS: ReadonlyArray<Duration.Duration> = [
  Duration.seconds(30),
  Duration.minutes(2),
  Duration.minutes(10),
];

export interface ThreadPullRequestLinkerLiveOptions {
  readonly retryDelays?: ReadonlyArray<Duration.Duration>;
}

/** One finished message to read, and how many times it has been read before. */
interface LinkWork {
  readonly event: MessageSentEvent;
  readonly attempt: number;
}

function isNewPullRequestByViewer(
  detail: Pick<PullRequestDetail, "viewerIsAuthor" | "createdAt">,
  thread: Pick<OrchestrationThreadShell, "createdAt">,
): boolean {
  const openedAt = Date.parse(detail.createdAt);
  const threadStartedAt = Date.parse(thread.createdAt);
  return (
    detail.viewerIsAuthor &&
    Number.isFinite(openedAt) &&
    Number.isFinite(threadStartedAt) &&
    openedAt >= threadStartedAt
  );
}

const make = (options?: ThreadPullRequestLinkerLiveOptions) =>
  Effect.gen(function* () {
    const retryDelays = options?.retryDelays ?? DEFAULT_RETRY_DELAYS;
    const scope = yield* Effect.scope;
    const orchestrationEngine = yield* OrchestrationEngineService;
    const projectionSnapshotQuery = yield* ProjectionSnapshotQuery;
    const threadMessages = yield* ProjectionThreadMessageRepository;
    const pullRequestService = yield* PullRequestService;
    const vcsStatus = yield* VcsStatusBroadcaster;

    // Pull requests already handled without a link command, keyed by thread
    // and number, so a link the agent repeats is not read from the host again.
    // Only the worker's one fiber touches it. Kept for the server's lifetime.
    const handled = new Set<string>();

    // A finished message's event carries no text when it only closes a
    // streamed one; the projection holds what streamed in, and it is written
    // before the event is published.
    const readMessageText = (event: MessageSentEvent) =>
      event.payload.text.length > 0
        ? Effect.succeed(event.payload.text)
        : threadMessages
            .getByMessageId({ messageId: event.payload.messageId })
            .pipe(
              Effect.map(Option.match({ onNone: () => "", onSome: (message) => message.text })),
            );

    /** Reads one message's pull request links. Answers whether the host left any unanswered. */
    const processMessage = Effect.fn("ThreadPullRequestLinker.processMessage")(function* (
      event: MessageSentEvent,
    ) {
      const text = yield* readMessageText(event);
      if (!CHANGE_REQUEST_LINK_HINT_PATTERN.test(text)) {
        return false;
      }
      const threadId = event.payload.threadId;
      const thread = Option.getOrNull(yield* projectionSnapshotQuery.getThreadShellById(threadId));
      if (thread === null || thread.archivedAt !== null) {
        return false;
      }
      const project = Option.getOrNull(
        yield* projectionSnapshotQuery.getProjectShellById(thread.projectId),
      );
      const provider = toSupportedProvider(project?.repositoryIdentity?.provider);
      if (project === null || provider === null) {
        return false;
      }
      const repository = changeRequestRepositoryName(project.repositoryIdentity);
      if (repository === null) {
        return false;
      }
      const projectHost =
        repositoryHostOf(project.repositoryIdentity) ?? defaultSourceControlHost(provider);
      if (projectHost === null) {
        return false;
      }
      const links = findChangeRequestUrls(text, {
        provider,
        allowedHosts: new Set([projectHost]),
      });
      if (links.length === 0) {
        return false;
      }

      let unanswered = false;

      for (const link of links) {
        const key = `${threadId}|${projectHost}/${repository.toLowerCase()}#${link.number}`;
        if (
          link.host !== projectHost ||
          link.repository.toLowerCase() !== repository.toLowerCase() ||
          thread.linkedPullRequests.some((linked) => linked.number === link.number) ||
          handled.has(key)
        ) {
          continue;
        }
        // A read that fails is no answer either way, so it is asked again later.
        const detail = yield* pullRequestService
          .detail({ projectId: project.id, host: projectHost, repository, number: link.number })
          .pipe(
            Effect.map(Option.some),
            Effect.catchCause((cause) =>
              Effect.logDebug("pull-request.link.detail-read-failed", {
                threadId,
                number: link.number,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(Option.none<PullRequestDetail>())),
            ),
          );
        if (Option.isNone(detail)) {
          unanswered = true;
          continue;
        }
        // When viewer lookup failed transiently, both `viewerIsAuthor` and
        // `viewer.canReview` are false; retry instead of permanently declining.
        if (
          detail.value.viewer !== undefined &&
          !detail.value.viewerIsAuthor &&
          !detail.value.viewer.canReview
        ) {
          unanswered = true;
          continue;
        }
        if (!isNewPullRequestByViewer(detail.value, thread)) {
          handled.add(key);
          continue;
        }
        if (detail.value.headBranch === thread.branch) {
          // The composer and sidebar read this PR from branch status. The push
          // can cache a missing PR just before the agent opens it.
          if (detail.value.state === "open") {
            const cwd = resolveThreadWorkingCwd({
              projectCwd: project.workspaceRoot,
              worktreePath: thread.worktreePath,
              effectiveCwd: thread.effectiveCwd,
            });
            const refreshed = yield* vcsStatus
              .refreshRemoteStatus(cwd, {
                skipUpstreamFetch: true,
                allowRecentPullRequest: false,
              })
              .pipe(Effect.option);
            if (Option.isNone(refreshed)) {
              unanswered = true;
              continue;
            }
          }
          handled.add(key);
          continue;
        }
        const createdAt = yield* nowIso;
        yield* orchestrationEngine
          .dispatch({
            type: "thread.pull-request.link",
            // One id per thread and pull request, so a repeat is the same command.
            commandId: CommandId.make(`pull-request-link:${threadId}:${link.number}`),
            threadId,
            number: link.number,
            url: detail.value.url,
            createdAt,
          })
          .pipe(
            Effect.tap(() =>
              Effect.logInfo("pull-request.link.linked", { threadId, number: link.number }),
            ),
            Effect.catchCause((cause) =>
              Effect.logWarning("pull-request.link.dispatch-failed", {
                threadId,
                number: link.number,
                cause: Cause.pretty(cause),
              }),
            ),
          );
      }
      return unanswered;
    });

    const processWork = (work: LinkWork) =>
      processMessage(work.event).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.failCause(cause)
            : Effect.logWarning("pull-request.link.message-failed", {
                threadId: work.event.payload.threadId,
                cause: Cause.pretty(cause),
              }).pipe(Effect.as(true)),
        ),
        Effect.flatMap((unanswered) => {
          const delay = retryDelays[work.attempt];
          // Read again after a while, off the worker, so later messages are not held up.
          return unanswered && delay !== undefined
            ? Effect.sleep(delay).pipe(
                Effect.andThen(worker.enqueue({ event: work.event, attempt: work.attempt + 1 })),
                Effect.forkIn(scope),
                Effect.asVoid,
              )
            : Effect.void;
        }),
      );

    const worker: DrainableWorker<LinkWork> = yield* makeDrainableWorker(processWork);

    const start: ThreadPullRequestLinkerShape["start"] = Effect.fn("start")(function* () {
      yield* Effect.forkScoped(
        Stream.runForEach(orchestrationEngine.streamDomainEvents, (event) =>
          event.type === "thread.message-sent" &&
          event.payload.role === "assistant" &&
          !event.payload.streaming
            ? worker.enqueue({ event, attempt: 0 })
            : Effect.void,
        ),
      );
    });

    return { start, drain: worker.drain } satisfies ThreadPullRequestLinkerShape;
  });

export const makeThreadPullRequestLinkerLive = (options?: ThreadPullRequestLinkerLiveOptions) =>
  Layer.effect(ThreadPullRequestLinker, make(options));

export const ThreadPullRequestLinkerLive = makeThreadPullRequestLinkerLive();
