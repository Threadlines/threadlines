/**
 * Ids for the events agents report and the events the server stores.
 *
 * @module eventIds
 */
import { EventId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as SecureRandom from "effect/crypto/SecureRandom";

/** Makes an event id that sorts after the ones this process made before it (UUIDv7). */
export const nextEventIdSync = (): EventId =>
  // Every step an agent takes adds to, and checks, large indexes whose keys are or
  // start with such an id. A random id lands on a random page, and the event loop
  // waits while the disk reads it. Ids in time order share the pages written last,
  // which are usually still in memory.
  EventId.make(SecureRandom.uuidV7Unsafe());

/** The same as an effect, which makes a new id each time it runs. */
export const nextEventId: Effect.Effect<EventId> = Effect.sync(nextEventIdSync);
