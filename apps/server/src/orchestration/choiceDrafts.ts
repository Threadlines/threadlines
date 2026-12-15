import type {
  ChoiceDraftAnswer,
  ChoiceDraftKey,
  ChoiceDraftSnapshot,
  SetChoiceDraftInput,
  ThreadId,
  UserInputQuestion,
} from "@threadlines/contracts";
import {
  choiceActivityId,
  closesPendingRequest,
  collectOpenPendingRequests,
  extractPendingRequestId,
  USER_INPUT_ACTIVITY_KINDS,
} from "@threadlines/shared/pendingRequests";
import { Effect, Option, Queue, Semaphore, Stream } from "effect";

import { OrchestrationEngineService } from "./Services/OrchestrationEngine.ts";
import { ProjectionSnapshotQuery } from "./Services/ProjectionSnapshotQuery.ts";
import { readRequestedUserInput } from "./userInput.ts";

const empty: ChoiceDraftSnapshot = { revision: 0, answers: {} };
const keyOf = (threadId: string, requestId: string) => JSON.stringify([threadId, requestId]);

function accepts(question: UserInputQuestion, answer: ChoiceDraftAnswer) {
  const picks = answer.selectedOptionLabels ?? [];
  const typed = Boolean(answer.customAnswer?.trim());
  if (answer.skipped) return !typed && picks.length === 0;
  if (typed) return picks.length === 0;
  return (
    (question.multiSelect || picks.length <= 1) &&
    new Set(picks).size === picks.length &&
    picks.every((pick) => question.options.some(({ label }) => label === pick))
  );
}

/** One in-memory store per host, shared by the owner and paired connections. */
export const makeChoiceDrafts = Effect.gen(function* () {
  const engine = yield* OrchestrationEngineService;
  const snapshots = yield* ProjectionSnapshotQuery;
  const cards = new Map<
    string,
    {
      threadId: string;
      questions: readonly UserInputQuestion[];
      snapshot: ChoiceDraftSnapshot;
    }
  >();
  const listeners = new Set<(key: string, value: ChoiceDraftSnapshot) => void>();
  const publish = (key: string, value: ChoiceDraftSnapshot) => {
    for (const send of listeners) send(key, value);
  };

  const openChoices = (threadId: ThreadId) =>
    Effect.gen(function* () {
      const open = new Map<string, readonly UserInputQuestion[]>();
      const result = yield* snapshots.getThreadDetailById(threadId).pipe(Effect.option);
      const thread = Option.getOrUndefined(Option.flatten(result));
      if (!thread || thread.archivedAt !== null || thread.move != null) return open;
      for (const { requestId, activity } of collectOpenPendingRequests(
        thread.activities,
        USER_INPUT_ACTIVITY_KINDS,
      )) {
        if (activity.id !== choiceActivityId(requestId)) continue;
        const requested = readRequestedUserInput(activity.payload);
        if (Option.isSome(requested) && !requested.value.elicitation) {
          open.set(keyOf(threadId, requestId), requested.value.questions);
        }
      }
      return open;
    });

  // Serialize the first lookup with closure so a late read cannot revive a draft.
  const lock = yield* Semaphore.make(1);
  const set = (input: SetChoiceDraftInput) =>
    lock.withPermits(1)(
      Effect.gen(function* () {
        const { threadId, requestId, questionId, answer } = input;
        const key = keyOf(threadId, requestId);
        const current = cards.get(key);
        const questions = current?.questions ?? (yield* openChoices(threadId)).get(key);
        if (!questions) return null;
        const question = questions.find(({ id }) => id === questionId);
        if (!question || !accepts(question, answer)) return null;
        const previous = current?.snapshot ?? empty;
        const snapshot = {
          revision: previous.revision + 1,
          answers: { ...previous.answers, [questionId]: answer },
        };
        cards.set(key, { threadId, questions, snapshot });
        publish(key, snapshot);
        return snapshot.revision;
      }),
    );

  const clear = (key: string) => {
    const card = cards.get(key);
    if (!card) return;
    cards.delete(key);
    publish(key, { revision: card.snapshot.revision + 1, answers: {} });
  };
  const events = yield* engine.subscribeDomainEvents;
  yield* Stream.runForEach(events, (event) => {
    if (event.type === "thread.activity-appended") {
      const { threadId, activity } = event.payload;
      if (!closesPendingRequest(activity, USER_INPUT_ACTIVITY_KINDS)) return Effect.void;
      const requestId = extractPendingRequestId(activity.payload);
      if (requestId)
        return lock.withPermits(1)(Effect.sync(() => clear(keyOf(threadId, requestId))));
    }
    if (
      event.type === "thread.deleted" ||
      event.type === "thread.archived" ||
      event.type === "thread.moved-away" ||
      event.type === "thread.reverted"
    ) {
      return lock.withPermits(1)(
        Effect.gen(function* () {
          const { threadId } = event.payload;
          const affected = [...cards].filter(([, card]) => card.threadId === threadId);
          if (affected.length === 0) return;
          const kept = event.type === "thread.reverted" ? yield* openChoices(threadId) : null;
          for (const [key] of affected) {
            if (!kept?.has(key)) clear(key);
          }
        }),
      );
    }
    return Effect.void;
  }).pipe(Effect.forkScoped);

  const subscribe = ({ threadId, requestId }: ChoiceDraftKey) =>
    Stream.callback<ChoiceDraftSnapshot>(
      (queue) =>
        Effect.gen(function* () {
          const key = keyOf(threadId, requestId);
          const send = (changed: string, value: ChoiceDraftSnapshot) => {
            if (changed === key) Queue.offerUnsafe(queue, value);
          };
          listeners.add(send);
          Queue.offerUnsafe(queue, cards.get(key)?.snapshot ?? empty);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              listeners.delete(send);
            }),
          );
        }),
      { bufferSize: 1, strategy: "sliding" },
    );

  return { set, subscribe };
});

export type ChoiceDrafts = Effect.Success<typeof makeChoiceDrafts>;
