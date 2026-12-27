/**
 * Reading a thread's detail together with the sequence it was read at, for a
 * subscriber that follows the snapshot with the events after that sequence.
 */
import type { ThreadId } from "@threadlines/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import type { ProjectionRepositoryError } from "../persistence/Errors.ts";
import type {
  ProjectionSnapshotQueryShape,
  ProjectionThreadDetailSnapshot,
} from "./Services/ProjectionSnapshotQuery.ts";
import { withFullRead } from "./threadState.ts";

/** A thread's detail labeled with a sequence read just before it, in two reads. */
export const readSequenceThenThread = (
  snapshots: Pick<ProjectionSnapshotQueryShape, "getSnapshotSequence" | "getThreadDetailById">,
  threadId: ThreadId,
  messages?: "recent",
): Effect.Effect<Option.Option<ProjectionThreadDetailSnapshot>, ProjectionRepositoryError> =>
  Effect.gen(function* () {
    // The sequence first: an event committed between the two reads is then in
    // the thread and sent again after it, where the other order would lose it.
    const { snapshotSequence } = yield* snapshots.getSnapshotSequence();
    const detail = yield* snapshots.getThreadDetailById(
      threadId,
      messages ? { messages } : undefined,
    );
    return Option.map(detail, (thread) => ({ snapshotSequence, thread }));
  });

/** A thread's detail with the sequence it was read at, off the server's thread where the service can. */
export const readThreadDetailSnapshot = (
  snapshots: Pick<
    ProjectionSnapshotQueryShape,
    "getSnapshotSequence" | "getThreadDetailById" | "getThreadDetailSnapshot"
  >,
  threadId: ThreadId,
): Effect.Effect<Option.Option<ProjectionThreadDetailSnapshot>, ProjectionRepositoryError> =>
  withFullRead<Option.Option<ProjectionThreadDetailSnapshot>>(
    snapshots.getThreadDetailSnapshot?.(threadId),
    readSequenceThenThread(snapshots, threadId),
  );
