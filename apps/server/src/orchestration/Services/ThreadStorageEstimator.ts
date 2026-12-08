/**
 * ThreadStorageEstimator - Estimates storage used by threads before bulk
 * deletion and verifies confirmed recovery after deletion.
 *
 * @module ThreadStorageEstimator
 */
import type {
  OrchestrationEstimateThreadStorageError,
  OrchestrationEstimateThreadStorageInput,
  OrchestrationEstimateThreadStorageResult,
  OrchestrationMeasureDeletedThreadRecoveryInput,
  OrchestrationMeasureDeletedThreadRecoveryResult,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface ThreadStorageEstimatorShape {
  readonly estimateThreadStorage: (
    input: OrchestrationEstimateThreadStorageInput,
  ) => Effect.Effect<
    OrchestrationEstimateThreadStorageResult,
    OrchestrationEstimateThreadStorageError
  >;

  readonly measureDeletedThreadRecovery: (
    input: OrchestrationMeasureDeletedThreadRecoveryInput,
  ) => Effect.Effect<
    OrchestrationMeasureDeletedThreadRecoveryResult,
    OrchestrationEstimateThreadStorageError
  >;
}

export class ThreadStorageEstimator extends Context.Service<
  ThreadStorageEstimator,
  ThreadStorageEstimatorShape
>()("threadlines/orchestration/Services/ThreadStorageEstimator") {}
