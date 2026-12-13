/**
 * OrchestrationEngineService - Service interface for orchestration command handling.
 *
 * Owns command validation/dispatch and in-memory read-model updates backed by
 * `OrchestrationEventStore` persistence. It does not own provider process
 * management or transport concerns (e.g. websocket request parsing).
 *
 * Uses Effect `Context.Service` for dependency injection. Command dispatch,
 * replay, and unknown-input decoding all return typed domain errors.
 *
 * @module OrchestrationEngineService
 */
import type { CommandId, OrchestrationCommand, OrchestrationEvent } from "@threadlines/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { OrchestrationDispatchError } from "../Errors.ts";
import type {
  OrchestrationCommandReceiptRepositoryError,
  OrchestrationEventStoreError,
} from "../../persistence/Errors.ts";
import type { OrchestrationCommandReceipt } from "../../persistence/Services/OrchestrationCommandReceipts.ts";
import type { OrchestrationEventStoreShape } from "../../persistence/Services/OrchestrationEventStore.ts";

export interface OrchestrationDispatchResult {
  readonly sequence: number;
  /** A repeated session approval wrote no new events and must not trigger cleanup. */
  readonly replayed?: boolean;
}

/** Local effects for a client send, executed by the serialized command worker. */
export interface OrchestrationDispatchOptions {
  /** Check requests outside the projection only when accepting a new prompt click. */
  readonly hasPendingPromptApproval?: Effect.Effect<boolean>;
  /** Runs after commit and before subscribers can start the provider turn. */
  readonly onMessageAccepted?: Effect.Effect<void>;
}

/**
 * OrchestrationEngineShape - Service API for orchestration command and event flow.
 */
export interface OrchestrationEngineShape {
  /**
   * Replay persisted orchestration events from an exclusive sequence cursor.
   *
   * @param fromSequenceExclusive - Sequence cursor (exclusive).
   * @returns Stream containing ordered events.
   */
  readonly readEvents: (
    fromSequenceExclusive: number,
  ) => Stream.Stream<OrchestrationEvent, OrchestrationEventStoreError, never>;

  /**
   * Read one thread's persisted events in `(fromSequenceExclusive,
   * toSequenceInclusive]`, oldest first, at most `limit`. See
   * OrchestrationEventStore.readThreadEvents.
   */
  readonly readThreadEvents: OrchestrationEventStoreShape["readThreadEvents"];

  /**
   * Dispatch a validated orchestration command.
   *
   * @param command - Valid orchestration command.
   * @returns Effect containing the sequence of the persisted event.
   *
   * Dispatch is serialized through an internal queue and deduplicated via
   * command receipts.
   */
  readonly dispatch: (
    command: OrchestrationCommand,
    options?: OrchestrationDispatchOptions,
  ) => Effect.Effect<OrchestrationDispatchResult, OrchestrationDispatchError, never>;

  /**
   * Read the receipt an earlier dispatch left for `commandId`, if any.
   *
   * Lets a caller that runs several dispatches under one client command
   * (a bootstrap turn start) answer a client retry the way `dispatch` would:
   * with the accepted sequence, or the original rejection.
   */
  readonly getCommandReceipt: (
    commandId: CommandId,
  ) => Effect.Effect<
    Option.Option<OrchestrationCommandReceipt>,
    OrchestrationCommandReceiptRepositoryError,
    never
  >;

  /**
   * Stream persisted domain events in dispatch order.
   *
   * This is a hot runtime stream (new events only), not a historical replay.
   * The underlying PubSub subscription is only established once the stream
   * runs — use `subscribeDomainEvents` when events must not be lost between
   * an earlier read (e.g. a projection snapshot) and stream consumption.
   */
  readonly streamDomainEvents: Stream.Stream<OrchestrationEvent>;

  /**
   * Subscribe to the domain-event feed within the current scope and return
   * the resulting hot stream.
   *
   * Unlike `streamDomainEvents`, the subscription is registered when this
   * effect runs, so events published afterwards are buffered even if the
   * stream is consumed later. This is required for snapshot-then-live
   * handlers: subscribe first, read the snapshot, then forward buffered
   * events newer than the snapshot — nothing falls into the gap.
   */
  readonly subscribeDomainEvents: Effect.Effect<
    Stream.Stream<OrchestrationEvent>,
    never,
    Scope.Scope
  >;
}

/**
 * OrchestrationEngineService - Service tag for orchestration engine access.
 *
 * @example
 * ```ts
 * const program = Effect.gen(function* () {
 *   const engine = yield* OrchestrationEngineService
 *   return yield* engine.dispatch(command)
 * })
 * ```
 */
export class OrchestrationEngineService extends Context.Service<
  OrchestrationEngineService,
  OrchestrationEngineShape
>()("threadlines/orchestration/Services/OrchestrationEngine/OrchestrationEngineService") {}
