import {
  type TextGenerationError,
  type ProviderInstanceId,
  type ProviderSession,
  type ThreadId,
  type ModelSelection,
  type ProviderRuntimeEvent,
  EventId,
  TurnId,
} from "@threadlines/contracts";
import { parseSessionKey } from "@threadlines/shared/threadParticipants";
import { randomUUIDv4 } from "@threadlines/shared/uuid";
import * as Effect from "effect/Effect";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Fiber from "effect/Fiber";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import type { TextGenerationRequest } from "../textGeneration/TextGenerationFromText.ts";
import { ProviderAdapterValidationError, type ProviderAdapterError } from "./Errors.ts";
import { makeSideRuntimeHome, removeSideRuntimeHome } from "./sideRuntimeHome.ts";
import type { ProviderAdapterShape } from "./Services/ProviderAdapter.ts";

type Adapter = ProviderAdapterShape<ProviderAdapterError>;
interface Review {
  session: ProviderSession;
  selection: ModelSelection;
  task?: Fiber.Fiber<void>;
}

// Only drivers with a tool-free generator opt in. A side session never starts
// the normal coding agent, even if generation fails or a late send arrives.
export const withSnapshotReviews = (
  adapter: Adapter,
  instanceId: ProviderInstanceId,
  generate: (request: TextGenerationRequest) => Effect.Effect<string, TextGenerationError>,
) =>
  Effect.gen(function* () {
    const scope = yield* Effect.scope;
    const events = yield* Effect.acquireRelease(
      PubSub.unbounded<ProviderRuntimeEvent>(),
      PubSub.shutdown,
    );
    const sessions = new Map<ThreadId, Review>();
    const provider = adapter.provider;
    const now = Effect.map(DateTime.now, DateTime.formatIso);
    const invalid = (issue: string) =>
      new ProviderAdapterValidationError({ provider, operation: "snapshot review", issue });
    const stop = (id: ThreadId) =>
      Effect.gen(function* () {
        const review = sessions.get(id);
        if (!review) return;
        sessions.delete(id);
        if (review.task) yield* Fiber.interrupt(review.task);
      });
    return {
      ...adapter,
      streamEvents: Stream.merge(adapter.streamEvents, Stream.fromPubSub(events)),
      startSession: (input) =>
        Effect.gen(function* () {
          const { threadId, modelSelection } = input;
          if (parseSessionKey(threadId).kind !== "side") {
            if (input.lockdown !== undefined)
              return yield* invalid("A review needs a side session.");
            return yield* adapter.startSession(input);
          }
          if (
            input.lockdown !== "side-review" ||
            !modelSelection ||
            modelSelection.instanceId !== instanceId ||
            input.contextSeed ||
            input.forkFrom ||
            input.resumeCursor !== undefined ||
            sessions.has(threadId)
          ) {
            return yield* invalid("This provider only supports fresh reviews of captured changes.");
          }
          const createdAt = yield* now;
          const session: ProviderSession = {
            provider,
            providerInstanceId: instanceId,
            threadId,
            snapshotReviewOnly: true,
            status: "ready",
            createdAt,
            updatedAt: createdAt,
            runtimeMode: input.runtimeMode,
            model: modelSelection.model,
            cwd: input.cwd,
          };
          sessions.set(threadId, { session, selection: modelSelection });
          return session;
        }),
      sendTurn: (input) =>
        Effect.gen(function* () {
          const { threadId } = input;
          if (parseSessionKey(threadId).kind !== "side") return yield* adapter.sendTurn(input);
          const turnId = TurnId.make(yield* randomUUIDv4);
          const review = sessions.get(threadId);
          if (!review || review.task || !input.input)
            return yield* invalid("No fresh review is waiting.");
          const stamp = Effect.gen(function* () {
            return {
              provider,
              threadId,
              turnId,
              eventId: EventId.make(yield* randomUUIDv4),
              createdAt: yield* now,
            };
          });
          const prompt = input.input;
          const run = Effect.gen(function* () {
            yield* PubSub.publish(events, {
              type: "turn.started",
              ...(yield* stamp),
              payload: { model: review.selection.model },
            });
            const text = yield* Effect.acquireUseRelease(
              makeSideRuntimeHome("review"),
              (cwd) =>
                generate({ operation: "review", prompt, modelSelection: review.selection, cwd }),
              removeSideRuntimeHome,
            );
            if (!text.trim()) return yield* invalid("The reviewer returned no text.");
            yield* PubSub.publish(events, {
              type: "content.delta",
              ...(yield* stamp),
              payload: { streamKind: "assistant_text", delta: text },
            });
          }).pipe(
            Effect.matchCauseEffect({
              onSuccess: () =>
                Effect.gen(function* () {
                  yield* PubSub.publish(events, {
                    type: "turn.completed",
                    ...(yield* stamp),
                    payload: { state: "completed" },
                  });
                }),
              onFailure: (cause) =>
                Effect.gen(function* () {
                  const error = Cause.squash(cause);
                  yield* PubSub.publish(events, {
                    type: "turn.completed",
                    ...(yield* stamp),
                    payload: {
                      state: "failed",
                      errorMessage: error instanceof Error ? error.message : "The review failed.",
                    },
                  });
                }),
            }),
          );
          review.session = { ...review.session, status: "running", activeTurnId: turnId };
          review.task = yield* run.pipe(Effect.forkIn(scope));
          return { threadId, turnId };
        }),
      interruptTurn: (id, turn) =>
        parseSessionKey(id).kind === "side" ? stop(id) : adapter.interruptTurn(id, turn),
      stopSession: (id) =>
        parseSessionKey(id).kind === "side" ? stop(id) : adapter.stopSession(id),
      hasSession: (id) =>
        parseSessionKey(id).kind === "side"
          ? Effect.sync(() => sessions.has(id))
          : adapter.hasSession(id),
      listSessions: () =>
        adapter
          .listSessions()
          .pipe(
            Effect.map((normal) => [...normal, ...Array.from(sessions.values(), (r) => r.session)]),
          ),
    } satisfies Adapter;
  });
