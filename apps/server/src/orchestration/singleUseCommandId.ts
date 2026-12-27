import { CommandId, type EventId } from "@threadlines/contracts";

/** Starts with "provider:", which is how the event store tells who acted. */
const SINGLE_USE_PREFIX = "provider:once:";

/**
 * An id for a command that is sent once, like the ones that store an agent's
 * steps. The engine keeps a receipt per command so that one sent twice runs
 * once. No later command can carry an id made here, so its receipt would never
 * be found: the engine neither looks for one nor saves one. That was 98% of
 * all receipts, and about a quarter of what storing a step wrote.
 *
 * A command that may be sent again needs an id of its own that stays the same.
 */
export const makeSingleUseCommandId = (eventId: EventId, tag: string): CommandId =>
  CommandId.make(`${SINGLE_USE_PREFIX}${eventId}:${tag}:${crypto.randomUUID()}`);

export const isSingleUseCommandId = (commandId: CommandId): boolean =>
  commandId.startsWith(SINGLE_USE_PREFIX);
