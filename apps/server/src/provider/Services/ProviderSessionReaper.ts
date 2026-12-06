import type { ThreadId } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

export interface ProviderSessionReaperShape {
  /**
   * Start the background provider session reaper within the provided scope.
   */
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;

  /**
   * Record that the user focused or interacted with `threadId` so the reaper
   * refreshes its idle clock and spares it from LRU eviction while active.
   */
  readonly noteThreadFocused?: (threadId: ThreadId) => Effect.Effect<void>;
}

export class ProviderSessionReaper extends Context.Service<
  ProviderSessionReaper,
  ProviderSessionReaperShape
>()("threadlines/provider/Services/ProviderSessionReaper") {}
