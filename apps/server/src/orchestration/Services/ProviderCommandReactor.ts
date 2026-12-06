/**
 * ProviderCommandReactor - Provider command reaction service interface.
 *
 * Owns background workers that react to orchestration intent events and
 * dispatch provider-side command execution.
 *
 * @module ProviderCommandReactor
 */
import type { OrchestrationWarmUpTurnInput } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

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
   * session early, where that applies (docs/early-agent-start.md). Only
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
   * Continues, or notes as stopped, each turn the previous server process was
   * running when it stopped (`thread.restart.continue`). Run once at startup,
   * after every reactor has started listening. Never fails.
   */
  readonly continueTurnsCutByRestart: Effect.Effect<void>;
}

/**
 * ProviderCommandReactor - Service tag for provider command reaction workers.
 */
export class ProviderCommandReactor extends Context.Service<
  ProviderCommandReactor,
  ProviderCommandReactorShape
>()("threadlines/orchestration/Services/ProviderCommandReactor") {}
