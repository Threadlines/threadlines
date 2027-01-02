/** The host checks proposed deletions again when the user answers. */
import { isDeepStrictEqual } from "node:util";
import { ScheduledTaskError, type ScheduledTaskId, type TurnId } from "@threadlines/contracts";
import { describeCadence } from "@threadlines/shared/scheduledTasks";
import { agentThreadsMode } from "@threadlines/shared/serverSettings";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import { ServerEnvironment } from "../environment/Services/ServerEnvironment.ts";
import { isLinkFenced } from "../orchestration/linkFence.ts";
import { OrchestrationEngineService } from "../orchestration/Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "../orchestration/Services/ProjectionSnapshotQuery.ts";
import { turnMessageOrigin } from "../orchestration/turnOrigin.ts";
import { ProjectionProjectRepository } from "../persistence/Services/ProjectionProjects.ts";
import { ProjectionTurnRepository } from "../persistence/Services/ProjectionTurns.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import {
  ScheduledTaskRepository,
  type ScheduledTaskRequestRow,
} from "./ScheduledTaskRepository.ts";
import { WebhookTaskRepository } from "./WebhookTaskRepository.ts";

/** Only the task id comes from the agent. The tool latches its own running turn. */
export interface DeleteProposal {
  readonly kind: "delete";
  readonly id: ScheduledTaskId;
  readonly turnId: TurnId;
}

type Caller = Pick<ScheduledTaskRequestRow, "threadId" | "participantId">;
type Deletion = Extract<ScheduledTaskRequestRow["payload"]["change"], { kind: "delete" }>;

export const isScheduledTaskError = Schema.is(ScheduledTaskError);
const refuse = (detail: string) => new ScheduledTaskError({ detail });
const changed =
  "The task, its run history or access changed. Nothing was deleted. Ask for a new review.";
const expired = "This request expired. Nothing was deleted. Ask for a new review.";

/** Use the same access and eligibility checks for the preview and the final write. */
export const makeTaskDeletion = Effect.gen(function* () {
  const repo = yield* ScheduledTaskRepository;
  const webhooks = yield* WebhookTaskRepository;
  const engine = yield* OrchestrationEngineService;
  const projects = yield* ProjectionProjectRepository;
  const turns = yield* ProjectionTurnRepository;
  const snapshots = yield* ProjectionSnapshotQuery;
  const settings = yield* ServerSettingsService;
  const environment = yield* ServerEnvironment;

  /** Only the message that started the turn counts, even after a steer. */
  const requester = (caller: Caller, turnId: TurnId, proposing: boolean) =>
    Effect.gen(function* () {
      const directRequest = proposing
        ? "Ask directly in a chat you started. Agents and scheduled runs can't request deletion for you."
        : "Couldn't verify the original request in this chat. Nothing was deleted. Check Scheduled.";
      const { threadId, participantId } = caller;
      const thread = Option.getOrUndefined(yield* snapshots.getThreadShellById(threadId));
      if (
        !thread ||
        thread.archivedAt !== null ||
        thread.parentThreadId !== null ||
        thread.scheduledRun != null ||
        thread.outsideOrigin != null ||
        thread.adoptedFromLink != null ||
        thread.move != null ||
        thread.pendingMove != null ||
        isLinkFenced(thread) ||
        (thread.outsideWork?.length ?? 0) > 0
      )
        return yield* refuse(directRequest);
      // The card remains answerable after the agent finishes replying.
      if (
        proposing &&
        (thread.session?.activeTurnId !== turnId ||
          (thread.session.participantId ?? null) !== participantId)
      )
        return yield* refuse(directRequest);
      const turn = Option.getOrUndefined(yield* turns.getByTurnId({ threadId, turnId }));
      if (turn?.pendingMessageId == null || turn.providerInitiated)
        return yield* refuse(directRequest);
      const message = Option.getOrUndefined(
        yield* snapshots.getThreadMessage({
          threadId,
          messageId: turn.pendingMessageId,
        }),
      );
      if (
        !message ||
        message.role !== "user" ||
        message.trigger !== undefined ||
        message.imported ||
        message.notSent ||
        message.sideTurnId !== undefined ||
        message.pullRequestWatch ||
        (message.participantId ?? null) !== participantId ||
        turnMessageOrigin({ message }) !== "person"
      ) {
        return yield* refuse(directRequest);
      }
      // Queues and failed steers preserve the original receipt. Message and
      // turn timestamps can both come from a phone whose clock is ahead or behind.
      if (message.eventSequence === undefined) return yield* refuse(directRequest);
      const [receipt] = yield* engine.readThreadEvents({
        threadId,
        fromSequenceExclusive: message.eventSequence - 1,
        toSequenceInclusive: message.eventSequence,
        limit: 1,
      });
      if (
        receipt?.type !== "thread.message-sent" ||
        receipt.payload.messageId !== message.id ||
        !receipt.metadata.ingestedAt
      )
        return yield* refuse(directRequest);
      return { projectId: thread.projectId, askedAt: Date.parse(receipt.metadata.ingestedAt) };
    });

  /** Check current eligibility and reconstruct the exact review for comparison on confirmation. */
  const prepare = (caller: Caller, proposal: DeleteProposal, expires: number, proposing = true) =>
    Effect.gen(function* () {
      const { id, turnId } = proposal;
      const { projectId, askedAt } = yield* requester(caller, turnId, proposing);
      const task = Option.getOrUndefined(yield* repo.getTask(id));
      if (!task || task.projectId !== projectId) {
        return yield* refuse(
          proposing
            ? "Choose a task in this chat's project on this computer."
            : "This task is no longer in this project on this computer. Nothing was deleted by this request.",
        );
      }
      if (task.status !== "paused" || !(Date.parse(task.updatedAt) < askedAt)) {
        return yield* refuse(
          proposing
            ? "Only a task already paused when this computer received the first message of the turn is eligible. For queued messages, the original receipt time counts. If the task changed later, the user can ask again in a new turn. Don't pause a task to delete it."
            : changed,
        );
      }
      if (task.cadence.kind === "manual" || task.cadence.kind === "webhook") {
        return yield* refuse(
          proposing
            ? "Only time-based tasks can be deleted in chat. Use Scheduled for this task."
            : changed,
        );
      }
      const history = yield* repo.deletionHistory(id);
      if (history.hasEvents)
        return yield* refuse("This task has event data. Nothing was deleted. Check Scheduled.");
      if (history.busy)
        return yield* refuse(
          "A run is starting, queued or in progress. Nothing was deleted. Wait until it finishes and ask again.",
        );

      // Read only the database row. Resolving Git identity here would hold the write lock.
      const project = Option.getOrUndefined(yield* projects.getById({ projectId }));
      if (!project || project.deletedAt !== null)
        return yield* refuse("This project isn't available on this computer. Nothing was deleted.");
      const computerName = (yield* environment.getDescriptor).label;
      const mode = agentThreadsMode(yield* settings.getSettings);
      if (mode === "off")
        return yield* refuse("Agents can no longer change scheduled tasks. Nothing was deleted.");
      const change: Deletion = {
        kind: "delete",
        turnId,
        mode,
        historyKey: history.historyKey,
        review: {
          id,
          projectId,
          revision: task.revision,
          projectName: project.title,
          computerName,
          schedule: `${describeCadence(task.cadence)} (${task.timeZone})`,
          lastRunAt: history.lastRunAt,
          runCount: history.runCount,
          expiresAt: new Date(expires).toISOString(),
        },
      };
      return { name: task.name, change };
    }).pipe(
      Effect.mapError((error) =>
        isScheduledTaskError(error)
          ? error
          : refuse("Couldn't verify the task and its history. Nothing was deleted."),
      ),
    );

  /** Consume a stale answer too. A storage failure must roll back both the claim and the deletion. */
  const respond = (
    request: ScheduledTaskRequestRow,
    change: Deletion,
    confirmedId: ScheduledTaskId | undefined,
    onCommit: Effect.Effect<void>,
  ) =>
    webhooks
      .transact(
        Effect.gen(function* () {
          const { id, expiresAt } = change.review;
          let detail: string | null = null;
          if (request.action !== "delete" || request.taskId !== id || confirmedId !== id) {
            detail =
              "Deletion wasn't confirmed for this task. Nothing was deleted. Ask for a new review.";
          } else {
            const checked = yield* prepare(
              request,
              { kind: "delete", id, turnId: change.turnId },
              Date.parse(expiresAt),
              false,
            ).pipe(Effect.result);
            if (Result.isFailure(checked)) detail = checked.failure.detail;
            else if (
              checked.success.name !== request.payload.name ||
              !isDeepStrictEqual(checked.success.change, change)
            )
              detail = changed;
          }

          // Check the clock after the reads. The periodic expiry sweep need not have run yet.
          const now = yield* Clock.currentTimeMillis;
          const tooLate = now >= Date.parse(expiresAt);
          if (tooLate) detail = expired;
          const claimed = yield* repo.decideRequest({
            requestId: request.requestId,
            status: detail === null ? "allowed" : tooLate ? "expired" : "failed",
            detail,
            now: new Date(now).toISOString(),
          });
          if (!claimed) return "That request was already answered or replaced.";
          if (detail !== null) return detail;
          yield* repo.deleteTaskAndHistory(id);
          return null;
        }),
        onCommit,
      )
      .pipe(
        Effect.mapError(() =>
          refuse("Couldn't save the answer. Check Scheduled before trying again."),
        ),
      );

  return { prepare, respond };
});
