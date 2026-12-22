import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { serverStartupSteps, type TimedStep } from "../startupSteps.ts";

/** Records how long `effect` ran as `step`. */
export const timeStartupStep =
  (step: TimedStep) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.suspend(() => {
      const startedAt = performance.now();
      return Effect.ensuring(
        effect,
        Effect.sync(() => serverStartupSteps.recordStep(step, performance.now() - startedAt)),
      );
    });

/**
 * Records how long `layer` took to build as `step`. Shared like any other
 * layer, so it builds and counts once however many layers depend on it.
 */
export const timeStartupLayer =
  (step: TimedStep) =>
  <A, E, R>(layer: Layer.Layer<A, E, R>): Layer.Layer<A, E, R> =>
    Layer.fromBuildMemo((memoMap, scope) =>
      timeStartupStep(step)(Layer.buildWithMemoMap(layer, memoMap, scope)),
    );
