import { Tool, Toolkit } from "effect/ai";
import * as Effect from "effect/Effect";
import type { ThreadId } from "@threadlines/contracts";
import type { ProjectionThreadState } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import {
  PullRequestWatchInput,
  PullRequestWatchResult,
} from "../orchestration/pullRequestWatch.ts";
import type { PullRequestAutomationWatcherShape } from "../orchestration/Services/PullRequestAutomationWatcher.ts";
import { latchCallerTurn } from "./callerTurn.ts";
import type { McpInvocationScope } from "./McpSessionRegistry.ts";
import { loadedOnDemand } from "./toolLoading.ts";

export const PullRequestWatchToolkit = Toolkit.make(
  loadedOnDemand(
    Tool.make("pr_watch", {
      description:
        "Watch a GitHub PR in this project. Pass the full 40-character headSha after a push. End your turn or keep working. Resume once on pass or failure (checks), or merge, queue removal or required check failure (merge). Both report closure, a new head or a 24h timeout. Stop or until=cancel cancels silently. No auto-merge or auto-fix.",
      parameters: PullRequestWatchInput,
      success: PullRequestWatchResult,
    })
      .annotate(Tool.Readonly, false)
      .annotate(Tool.Destructive, false)
      .annotate(Tool.Idempotent, true)
      .annotate(Tool.OpenWorld, true)
      .annotate(Tool.Title, "Watch a pull request"),
  ),
);

export function makePullRequestWatchHandler(deps: {
  readonly watcher: Pick<PullRequestAutomationWatcherShape, "watch">;
  readonly readThread: (id: ThreadId) => Effect.Effect<ProjectionThreadState | undefined>;
  readonly isLive: (scope: McpInvocationScope) => Effect.Effect<boolean>;
}) {
  const refused = {
    outcome: "refused",
    detail: "Pull request watches aren't available in this session.",
  } as const;
  return (
    scope: McpInvocationScope,
    input: PullRequestWatchInput,
  ): Effect.Effect<PullRequestWatchResult> =>
    Effect.gen(function* () {
      if (
        scope.side ||
        scope.toolDirectory !== undefined ||
        scope.outsideLimit !== undefined ||
        !scope.roomTools.has("pr_watch") ||
        !(yield* deps.isLive(scope))
      )
        return refused;
      const caller = yield* latchCallerTurn(deps.readThread, scope);
      if (!("thread" in caller)) return refused;
      return yield* deps.watcher.watch(
        { threadId: scope.threadId, participantId: scope.participantId, turnId: caller.turnId },
        input,
        deps.isLive(scope),
      );
    });
}
