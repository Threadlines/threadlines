import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

export interface SourceControlAuthEventsShape {
  /** Monotonic revision bumped whenever host credentials change on this server. */
  readonly currentRevision: Effect.Effect<number>;
  /** Subscribe before reading `currentRevision` so no change in between is lost. */
  readonly subscribeChanges: Effect.Effect<Stream.Stream<number>, never, Scope.Scope>;
  /** Invalidate server-side auth caches and publish the next revision to all clients. */
  readonly notifyChanged: Effect.Effect<number>;
}

export class SourceControlAuthEvents extends Context.Service<
  SourceControlAuthEvents,
  SourceControlAuthEventsShape
>()("threadlines/source-control/SourceControlAuthEvents") {}

export interface SourceControlAuthEventsOptions {
  readonly onBeforePublish?: Effect.Effect<void>;
}

export const make = (options: SourceControlAuthEventsOptions = {}) =>
  Effect.gen(function* () {
    const revisionRef = yield* Ref.make(0);
    const changesPubSub = yield* PubSub.unbounded<number>();
    const onBeforePublish = options.onBeforePublish ?? Effect.void;

    return SourceControlAuthEvents.of({
      currentRevision: Ref.get(revisionRef),
      subscribeChanges: PubSub.subscribe(changesPubSub).pipe(Effect.map(Stream.fromSubscription)),
      notifyChanged: Effect.gen(function* () {
        yield* onBeforePublish.pipe(Effect.ignore);
        const nextRevision = yield* Ref.updateAndGet(revisionRef, (revision) => revision + 1);
        yield* PubSub.publish(changesPubSub, nextRevision);
        return nextRevision;
      }),
    });
  });

export const layer = Layer.effect(SourceControlAuthEvents, make());
