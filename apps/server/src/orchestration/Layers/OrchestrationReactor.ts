import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  OrchestrationReactor,
  type OrchestrationReactorShape,
} from "../Services/OrchestrationReactor.ts";
import { CheckpointReactor } from "../Services/CheckpointReactor.ts";
import { ChildThreadReactor } from "../Services/ChildThreadReactor.ts";
import { GoalWaitReactor } from "../Services/GoalWaitReactor.ts";
import { ProviderCommandReactor } from "../Services/ProviderCommandReactor.ts";
import { ProviderRuntimeIngestionService } from "../Services/ProviderRuntimeIngestion.ts";
import { ThreadDeletionReactor } from "../Services/ThreadDeletionReactor.ts";
import { ThreadDiffStatBaselineReactor } from "../Services/ThreadDiffStatBaselineReactor.ts";
import { VerificationReactor } from "../Services/VerificationReactor.ts";

export const makeOrchestrationReactor = Effect.gen(function* () {
  const providerRuntimeIngestion = yield* ProviderRuntimeIngestionService;
  const providerCommandReactor = yield* ProviderCommandReactor;
  const childThreadReactor = yield* ChildThreadReactor;
  const goalWaitReactor = yield* GoalWaitReactor;
  const checkpointReactor = yield* CheckpointReactor;
  const threadDeletionReactor = yield* ThreadDeletionReactor;
  const threadDiffStatBaselineReactor = yield* ThreadDiffStatBaselineReactor;
  const verificationReactor = yield* VerificationReactor;

  const start: OrchestrationReactorShape["start"] = Effect.fn("start")(function* () {
    yield* providerRuntimeIngestion.start();
    yield* providerCommandReactor.start();
    // Cancel in-flight verifications from a previous process before child recovery inspects them.
    yield* verificationReactor.start();
    // After the sessions the previous process left are settled.
    const cutTurns = yield* providerCommandReactor.turnsCutByRestart;
    yield* childThreadReactor.start({
      cutByRestart: new Set(cutTurns.map((turn) => turn.threadId)),
    });
    yield* goalWaitReactor.start();
    yield* checkpointReactor.start({ cutTurns });
    yield* threadDeletionReactor.start();
    yield* threadDiffStatBaselineReactor.start();
  });

  return {
    start,
    continueTurnsCutByRestart: providerCommandReactor.continueTurnsCutByRestart(
      childThreadReactor.cutTurnDealtWith,
    ),
  } satisfies OrchestrationReactorShape;
});

export const OrchestrationReactorLive = Layer.effect(
  OrchestrationReactor,
  makeOrchestrationReactor,
);
