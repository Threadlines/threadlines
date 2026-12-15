import type { ThreadId, TurnId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import type { ServerConfigShape } from "../config.ts";

// Each subscription lasts only while a visible composer is empty. A stream
// releases its entry on disconnect too, even if the client cannot send a final update.
export function makeSuggestionRetryPresence() {
  const viewers = new Set<{ threadId: ThreadId; turnId: TurnId }>();
  return {
    subscribe: (threadId: ThreadId, turnId: TurnId) =>
      Stream.fromEffect(
        Effect.acquireUseRelease(
          Effect.sync(() => {
            const entry = { threadId, turnId };
            viewers.add(entry);
            return entry;
          }),
          () => Effect.never,
          (entry) => Effect.sync(() => viewers.delete(entry)),
        ),
      ),
    hasEmptyComposer: (threadId: ThreadId, turnId: TurnId) => {
      for (const entry of viewers) {
        if (entry.threadId === threadId && entry.turnId === turnId) return true;
      }
      return false;
    },
  };
}

const byServer = new WeakMap<ServerConfigShape, ReturnType<typeof makeSuggestionRetryPresence>>();

export function suggestionRetryPresence(config: ServerConfigShape) {
  let presence = byServer.get(config);
  if (!presence) {
    presence = makeSuggestionRetryPresence();
    byServer.set(config, presence);
  }
  return presence;
}
