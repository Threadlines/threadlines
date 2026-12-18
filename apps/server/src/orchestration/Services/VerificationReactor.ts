/**
 * VerificationReactor - runs project verification scripts automatically when
 * an agent turn edits files (or on manual request), auto-retries failures up
 * to the configured cap, cancels runs on interruption, and recovers in-flight
 * runs on startup.
 *
 * @module VerificationReactor
 */
import type { ThreadId, TurnId } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface VerificationReactorShape {
  /** Start watching orchestration events and recover any runs cut by a restart. */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /**
   * Ensure a completed turn has been evaluated for verification (used when
   * background tasks finish quietly without starting another turn).
   */
  readonly ensureTurnVerified: (threadId: ThreadId, turnId: TurnId) => Effect.Effect<void>;

  /** Resolves once queued work and active runs settle. For tests. */
  readonly drain: Effect.Effect<void>;
}

export class VerificationReactor extends Context.Service<
  VerificationReactor,
  VerificationReactorShape
>()("threadlines/orchestration/Services/VerificationReactor") {}
