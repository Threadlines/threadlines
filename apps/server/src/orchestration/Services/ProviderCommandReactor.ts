/**
 * ProviderCommandReactor - Provider command reaction service interface.
 *
 * Owns background workers that react to orchestration intent events and
 * dispatch provider-side command execution.
 *
 * @module ProviderCommandReactor
 */
import type {
  GitCommandError,
  MessageId,
  OrchestrationWarmUpTurnInput,
  ThreadId,
} from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

import type { ProjectionRepositoryError } from "../../persistence/Errors.ts";

/** What became of a turn a restart cut off. */
export interface CutTurnOutcome {
  readonly threadId: ThreadId;
  /** The message that continues it. Null: it was noted as stopped, or the thread had moved on. */
  readonly continuedWith: MessageId | null;
}

/**
 * ProviderCommandReactorShape - Service API for provider command reactors.
 */
export interface ProviderCommandReactorShape {
  /**
   * Start reacting to provider-intent orchestration domain events.
   *
   * The returned effect must be run in a scope so all worker fibers can be
   * finalized on shutdown.
   *
   * Filters orchestration domain events to provider-intent types before
   * processing.
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /**
   * Resolves when the internal processing queue is empty and idle.
   * Intended for test use to replace timing-sensitive sleeps.
   */
  readonly drain: Effect.Effect<void>;

  /**
   * The user is typing a message for a thread's agent: start its stopped
   * session early, where that applies. Only
   * queues the work; never fails.
   */
  readonly warmUp: (input: OrchestrationWarmUpTurnInput) => Effect.Effect<void>;

  /**
   * The user focused an empty composer (or opened a new thread): warm only
   * zero-session-artifact standby processes/servers and the git scratch index,
   * never starting a full provider session. Only queues the work; never fails.
   */
  readonly warmUpStandby: (input: OrchestrationWarmUpTurnInput) => Effect.Effect<void>;

  /**
   * Readies a thread's worktree for an agent that starts without a turn, as a
   * code review does: a stored worktree comes back, and setup starts for
   * packages that were cleared.
   */
  readonly prepareWorktree: (
    threadId: ThreadId,
  ) => Effect.Effect<void, GitCommandError | ProjectionRepositoryError>;

  /**
   * The threads whose turn a restart cut off and that
   * `continueTurnsCutByRestart` has not dealt with yet. Known once `start`
   * returns.
   */
  readonly threadsCutByRestart: Effect.Effect<ReadonlySet<ThreadId>>;

  /**
   * Continues, or notes as stopped, each turn a restart cut off
   * (`thread.restart.continue`). Run once at startup, after every reactor has
   * started listening. `dealtWith` runs for each thread once that is decided,
   * whichever way it went. Never fails.
   */
  readonly continueTurnsCutByRestart: (
    dealtWith?: (turn: CutTurnOutcome) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
}

/**
 * ProviderCommandReactor - Service tag for provider command reaction workers.
 */
export class ProviderCommandReactor extends Context.Service<
  ProviderCommandReactor,
  ProviderCommandReactorShape
>()("threadlines/orchestration/Services/ProviderCommandReactor") {}
