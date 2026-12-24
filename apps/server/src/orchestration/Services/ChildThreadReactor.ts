/**
 * ChildThreadReactor - the server's side of threads an agent starts.
 *
 * Sets up each child once its request is cleared to start, settles an answer
 * that was waiting on a child's background work once the child goes quiet,
 * settles requests whose child session stopped mid-answer, takes back
 * approvals when the setting is turned off, and on startup settles or
 * resumes whatever the previous process left open.
 *
 * @module ChildThreadReactor
 */
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type { ThreadId } from "@threadlines/contracts";

import type { CutTurnOutcome } from "./ProviderCommandReactor.ts";

export interface ChildThreadReactorShape {
  /**
   * Start reacting to child-thread events. Run in a scope so its fibers end
   * on shutdown. Settles requests left open by the previous process before it
   * returns, so start it after the provider command reactor has settled the
   * sessions that process left behind.
   *
   * `cutByRestart`: threads whose cut turn may still continue. What their
   * parents wait on is left open until `cutTurnDealtWith` says how that went.
   */
  readonly start: (options?: {
    readonly cutByRestart?: ReadonlySet<ThreadId>;
  }) => Effect.Effect<void, never, Scope.Scope>;

  /**
   * A cut turn was continued, noted as stopped, or overtaken: settles what
   * startup left open for its thread and the continue does not answer. Leaves
   * anything asked since then alone. Never fails.
   */
  readonly cutTurnDealtWith: (turn: CutTurnOutcome) => Effect.Effect<void>;

  /** Resolves when the event queue is empty and idle. For tests. */
  readonly drain: Effect.Effect<void>;
}

export class ChildThreadReactor extends Context.Service<
  ChildThreadReactor,
  ChildThreadReactorShape
>()("threadlines/orchestration/Services/ChildThreadReactor") {}
